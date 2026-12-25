import { randomUUID } from "node:crypto";
import type { WorkspaceSnapshot } from "@web-agent/contracts";
import type { RunWorker } from "./run-worker.ts";
import type { EngineStore } from "../infrastructure/persistence/store.ts";

interface ChildAgent {
  threadId: string;
  parentThreadId: string;
  runId: string;
  settled: boolean;
  promise: Promise<unknown>;
}

export interface SpawnAgentInput {
  parentThreadId: string;
  task: string;
  label?: string;
}

/** Per-parent concurrency limit for in-flight subagents. */
export const MAX_ACTIVE_SUBAGENTS = 3;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("等待已取消"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("等待已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * In-process subagents. A child gets its own hidden thread + run and is
 * executed on this engine process (not the claim queue), so a parent waiting
 * on `wait_agent` cannot deadlock with ENGINE_WORKER_CONCURRENCY=1.
 *
 * - Depth is limited to 1: a child cannot spawn another child.
 * - At most MAX_ACTIVE_SUBAGENTS children run at once per parent.
 * - Children inherit the parent's model config and permission mode, so every
 *   write / shell call they make still goes through the same approvals.
 * - The registry is in-memory per engine process: a restart orphans the
 *   bookkeeping, and the reaper fails any child run that was still running.
 */
export class SubagentService {
  private readonly children = new Map<string, ChildAgent>();
  private counter = 0;

  constructor(
    private readonly deps: {
      store: EngineStore;
      worker: RunWorker;
      leaseSeconds: number;
    },
  ) {}

  async spawn(input: SpawnAgentInput): Promise<{ agentId: string; threadId: string }> {
    const { store } = this.deps;
    const parentThread = await store.getThread(input.parentThreadId);
    if (!parentThread) throw new Error("父会话不存在");
    if (parentThread.parentThreadId) {
      throw new Error("子智能体不能继续派生子智能体（深度限制为 1）");
    }

    const active = [...this.children.values()].filter(
      (child) => child.parentThreadId === input.parentThreadId && !child.settled,
    ).length;
    if (active >= MAX_ACTIVE_SUBAGENTS) {
      throw new Error(`已有 ${active} 个子智能体在运行（上限 ${MAX_ACTIVE_SUBAGENTS}），请先 wait_agent 或 close_agent`);
    }

    // The parent run carries the model + permission snapshot to inherit.
    const parentRun = await store.findLatestRun(input.parentThreadId);
    if (!parentRun) throw new Error("父会话还没有运行记录，无法继承模型配置");

    const devices = await store.listThreadDevices(input.parentThreadId);
    const primary = devices.find((device) => device.isPrimary) ?? devices[0];
    if (!primary) throw new Error("父会话没有可用设备/工作区");
    const workspace: WorkspaceSnapshot = {
      id: primary.workspaceId,
      name: primary.workspaceName,
      path: primary.workspacePath,
      deviceId: primary.deviceId,
    };

    const threadId = randomUUID();
    const label = input.label?.trim() || `子智能体 ${++this.counter}`;
    await store.createThread(threadId, workspace, {
      parentThreadId: input.parentThreadId,
      agentLabel: label,
      hidden: true,
    });
    const { run } = await store.createRunWithUserMessage(
      threadId,
      input.task,
      parentRun.modelConfig,
      parentRun.permissionMode,
    );
    const child: ChildAgent = {
      threadId,
      parentThreadId: input.parentThreadId,
      runId: run.id,
      settled: false,
      promise: Promise.resolve(),
    };
    child.promise = this.startRun(threadId, run.id).finally(() => {
      child.settled = true;
    });
    this.children.set(threadId, child);
    await store.appendEvent(parentRun.id, {
      type: "subagent.spawned",
      childThreadId: threadId,
      label,
      task: input.task.slice(0, 500),
    });
    return { agentId: threadId, threadId };
  }

  private startRun(threadId: string, runId: string): Promise<void> {
    const { store, worker, leaseSeconds } = this.deps;
    return (async () => {
      const started = await store.startRunInProcess(runId, leaseSeconds);
      if (!started) throw new Error("子智能体 run 无法启动（可能已被取消）");
      const fresh = await store.getRun(runId);
      if (!fresh) throw new Error("子智能体 run 不存在");
      await worker.executeInProcess(fresh);
    })().catch((error) => {
      console.error(`[subagent] thread ${threadId} run ${runId} failed:`, error);
    });
  }

  async wait(
    agentId: string,
    timeoutMs = 300_000,
    signal?: AbortSignal,
  ): Promise<{ status: string; content: string; error?: string }> {
    const child = this.children.get(agentId);
    if (!child) {
      return { status: "unknown", content: "", error: "子智能体不存在或已关闭" };
    }
    const deadline = Date.now() + timeoutMs;
    while (!child.settled && Date.now() < deadline) {
      await sleep(250, signal);
    }
    const run = await this.deps.store.getRun(child.runId);
    const messages = await this.deps.store.listMessages(agentId);
    const final = messages
      .filter((message) => message.role === "assistant" && !message.toolCalls?.length)
      .at(-1);
    const status = run?.status ?? "unknown";
    return {
      status,
      content: final?.content ?? "",
      error: run?.error ?? undefined,
    };
  }

  async sendInput(agentId: string, message: string): Promise<void> {
    const child = this.children.get(agentId);
    if (!child) throw new Error("子智能体不存在或已关闭");
    if (!child.settled) throw new Error("子智能体仍在运行，请先 wait_agent 等待完成");
    const thread = await this.deps.store.getThread(agentId);
    const previous = await this.deps.store.findLatestRun(agentId);
    if (!thread || !previous) throw new Error("子智能体会话状态异常");
    const { run } = await this.deps.store.createRunWithUserMessage(
      agentId,
      message,
      previous.modelConfig,
      previous.permissionMode,
    );
    child.runId = run.id;
    child.settled = false;
    child.promise = this.startRun(agentId, run.id).finally(() => {
      child.settled = true;
    });
  }

  async close(agentId: string): Promise<void> {
    const child = this.children.get(agentId);
    if (!child) return;
    this.children.delete(agentId);
    if (child.settled) return;
    await this.deps.store.cancelRun(child.runId);
    this.deps.worker.abortActive(child.runId);
  }

  /**
   * Called when a parent run ends: still-running children are cancelled (a
   * parent that stopped waiting no longer needs them), finished ones stay
   * addressable so a later turn can `send_input` to continue their context.
   * Finished children are capped per parent to bound memory.
   */
  async onParentRunSettled(parentThreadId: string): Promise<void> {
    const running = [...this.children.values()].filter(
      (child) => child.parentThreadId === parentThreadId && !child.settled,
    );
    await Promise.allSettled(running.map((child) => this.close(child.threadId)));
    const finished = [...this.children.values()]
      .filter((child) => child.parentThreadId === parentThreadId)
      .sort((a, b) => a.runId.localeCompare(b.runId));
    for (const child of finished.slice(0, Math.max(0, finished.length - MAX_KEPT_SUBAGENTS))) {
      this.children.delete(child.threadId);
    }
  }
}

/** Finished children kept per parent for later `send_input` continuations. */
const MAX_KEPT_SUBAGENTS = 12;
