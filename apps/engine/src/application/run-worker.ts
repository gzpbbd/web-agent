import type {
  AssistantMeta,
  EngineModelConfig,
  MessageDto,
  TokenUsage,
} from "@web-agent/contracts";
import {
  AgentLoop,
  RunCancelledError,
  type AgentLoopEvent,
  type AgentLoopPersistence,
  type AgentLoopPermissionPort,
  type AgentLoopResult,
  type AgentLoopRetryOptions,
} from "../domain/agent-loop.ts";
import { ModelRequestError } from "../domain/model.ts";
import type { ModelMessage, ModelProvider } from "../domain/model.ts";
import { decidePermission, summarizeArgs } from "../domain/permissions.ts";
import { buildContextMessage, buildSystemPrompt } from "../domain/system-prompt.ts";
import type { AgentDeviceTarget } from "../domain/system-prompt.ts";
import type { ToolRegistry } from "../domain/tools.ts";
import { localDeviceId } from "../infrastructure/persistence/store.ts";
import type { EngineStore, RunRecord } from "../infrastructure/persistence/store.ts";
import { CompactionService } from "./compaction-service.ts";
import { DeviceToolRouter, type DeviceInvokePort } from "./device-router.ts";
import { DeltaBatcher } from "./delta-batcher.ts";
import { loadWorkspaceContext } from "./workspace-context.ts";
import { McpToolExecutor, type McpManager } from "./mcp-manager.ts";

export interface RunWorkerOptions {
  store: EngineStore;
  tools: ToolRegistry;
  /** Reaches Runner devices through the message bus. */
  deviceClient: DeviceInvokePort;
  providerFactory: (
    config: EngineModelConfig,
    context: { runId: string; threadId: string },
  ) => ModelProvider;
  maxSteps: number;
  pollMs: number;
  concurrency: number;
  compaction: CompactionService;
  memory: {
    promptLimit: number;
    promptMaxChars: number;
  };
  retry: AgentLoopRetryOptions;
  toolOutputSpillChars: number;
  leaseSeconds: number;
  heartbeatMs: number;
  reapIntervalMs: number;
  approvalTimeoutMs: number;
  /** Called after every run settles (completed / failed / cancelled). */
  onRunSettled?: (run: RunRecord) => Promise<void>;
  /** MCP servers configured by the workspace / user (optional). */
  mcp?: McpManager;
}

const emptyUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
const TOOL_RESULT_PRUNE_THRESHOLD = 8192;
const TOOL_RESULT_HEAD = 4096;
const TOOL_RESULT_TAIL = 1024;

function pruneToolResult(content: string): string {
  if (content.length <= TOOL_RESULT_PRUNE_THRESHOLD) return content;
  return (
    `${content.slice(0, TOOL_RESULT_HEAD)}\n\n` +
    "[... 工具结果过长，中间已剪枝；完整内容可用 read_tool_output 或重新执行工具查看 ...]\n\n" +
    content.slice(-TOOL_RESULT_TAIL)
  );
}

function toModelMessage(message: MessageDto): ModelMessage | null {
  if (message.role === "tool") {
    if (!message.toolCallId) return null;
    return {
      role: "tool",
      toolCallId: message.toolCallId,
      name: message.name ?? undefined,
      content: pruneToolResult(message.content),
    };
  }
  if (message.role === "assistant") {
    // 回传历史里的思考原文：DeepSeek / GLM 的 thinking 模式在带 tool_calls 的
    // 多轮请求里要求 reasoning_content 原样带回，否则返回 400。
    const reasoningContent = message.meta?.reasoning ?? undefined;
    if (message.toolCalls?.length) {
      return {
        role: "assistant",
        content: message.content,
        toolCalls: message.toolCalls,
        reasoningContent,
      };
    }
    return { role: "assistant", content: message.content, reasoningContent };
  }
  return { role: message.role, content: message.content };
}

/**
 * Drops dangling tool calls / orphan tool results left by a crash between
 * persisting an assistant step and its tool results. Without this the next
 * model request would be rejected for an invalid tool_call/tool pairing.
 */
function sanitizeHistory(messages: ModelMessage[]): ModelMessage[] {
  const resultIds = new Set<string>();
  for (const message of messages) {
    if (message.role === "tool" && message.toolCallId) resultIds.add(message.toolCallId);
  }
  const keptCallIds = new Set<string>();
  const normalized = messages.map((message) => {
    if (message.role === "assistant" && message.toolCalls?.length) {
      const kept = message.toolCalls.filter((call) => resultIds.has(call.id));
      for (const call of kept) keptCallIds.add(call.id);
      return kept.length > 0 ? { ...message, toolCalls: kept } : { ...message, toolCalls: undefined };
    }
    return message;
  });
  return normalized.filter(
    (message) =>
      message.role !== "tool" ||
      (message.toolCallId !== undefined && keptCallIds.has(message.toolCallId)),
  );
}

/**
 * DB-backed run executor.
 *
 * Every engine process runs one or more loops; a run is claimed with
 * `FOR UPDATE SKIP LOCKED`, so adding engine instances adds throughput without
 * sticky sessions or shared memory. All observable state goes to PostgreSQL.
 * Runs carry a lease: the worker heartbeats while executing and a reaper marks
 * expired `running` runs as failed so a crashed worker cannot block a thread
 * forever.
 */
export class RunWorker {
  private running = false;
  private loops: Promise<void>[] = [];
  private readonly active = new Map<string, AbortController>();
  private readonly wakeResolvers = new Set<() => void>();
  private reapTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: RunWorkerOptions) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.reap();
    this.reapTimer = setInterval(() => void this.reap(), this.options.reapIntervalMs);
    this.reapTimer.unref?.();
    for (let i = 0; i < this.options.concurrency; i += 1) {
      this.loops.push(this.loop());
    }
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }
    for (const controller of this.active.values()) controller.abort();
    this.wake();
    await Promise.allSettled(this.loops);
    this.loops = [];
  }

  /** Abort the in-process worker task immediately after a cancel request. */
  abortActive(runId: string): void {
    this.active.get(runId)?.abort();
  }

  /** Executes a run on this process without going through the claim queue. */
  executeInProcess(run: RunRecord): Promise<void> {
    return this.execute(run);
  }

  /** Wake idle pollers so a newly queued run starts right away. */
  wake(): void {
    for (const resolve of [...this.wakeResolvers]) resolve();
  }

  private async reap(): Promise<void> {
    try {
      const count = await this.options.store.reapExpiredRuns(
        "worker 失联（运行租约过期），本次运行已终止",
      );
      if (count > 0) console.error(`[worker] reaped ${count} expired run(s)`);
    } catch (error) {
      console.error("[worker] reap failed:", error);
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.wakeResolvers.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.wakeResolvers.add(finish);
    });
  }

  private async loop(): Promise<void> {
    const { store, pollMs } = this.options;
    while (this.running) {
      let run: RunRecord | null = null;
      try {
        run = await store.claimNextRun(this.options.leaseSeconds);
      } catch (error) {
        console.error("[worker] claim failed:", error);
        if (this.running) await this.wait(pollMs);
        continue;
      }
      if (!run) {
        await this.wait(pollMs);
        continue;
      }
      try {
        await this.execute(run);
      } catch (error) {
        console.error(`[worker] run ${run.id} crashed:`, error);
        if (this.running) await this.wait(pollMs);
      }
    }
  }

  private async execute(run: RunRecord): Promise<void> {
    const {
      store,
      tools,
      deviceClient,
      maxSteps,
      providerFactory,
      compaction,
      memory,
      retry,
      toolOutputSpillChars,
      leaseSeconds,
      heartbeatMs,
      approvalTimeoutMs,
    } = this.options;
    const controller = new AbortController();
    this.active.set(run.id, controller);

    let watcher: NodeJS.Timeout | undefined;
    let partialText = "";
    let provider: ModelProvider | null = null;
    const modelName = run.modelConfig.name || run.modelConfig.model;
    const deltas = new DeltaBatcher({
      intervalMs: 80,
      maxChars: 256,
      write: (delta) => store.appendEvent(run.id, { type: "message.delta", delta }),
    });

    try {
      const thread = await store.getThread(run.threadId);
      if (!thread) {
        await store.failRun(run.id, "会话不存在，无法执行");
        return;
      }

      // A queued run may have been cancelled between claim and execution.
      const fresh = await store.getRun(run.id);
      if (!fresh || fresh.status !== "running") return;

      provider = providerFactory(fresh.modelConfig, { runId: run.id, threadId: thread.id });

      await store.appendEvent(run.id, { type: "run.started", model: modelName });

      // Cross-instance cancellation + lease heartbeat. Started before
      // compaction so a long summarization call is cancellable too.
      let lastHeartbeat = Date.now();
      let polling = false;
      watcher = setInterval(() => {
        if (polling) return;
        polling = true;
        void (async () => {
          try {
            const current = await store.getRun(run.id);
            if (!this.running || current?.status === "cancelled") {
              controller.abort();
              return;
            }
            if (Date.now() - lastHeartbeat >= heartbeatMs) {
              lastHeartbeat = Date.now();
              const alive = await store.heartbeatRun(run.id, leaseSeconds);
              if (!alive) controller.abort();
            }
          } catch {
            // Transient DB errors are retried on the next tick.
          } finally {
            polling = false;
          }
        })();
      }, 250);
      watcher.unref?.();

      const history = await store.listMessages(thread.id, { includeToolSteps: true });
      // Devices mounted in this thread decide where each tool call runs.
      const mounted = await store.listThreadDevices(thread.id);
      const primaryDevice = mounted.find((device) => device.isPrimary) ?? mounted[0];
      const deviceTargets: AgentDeviceTarget[] = await Promise.all(
        mounted.map(async (device) => ({
          id: device.deviceId,
          name: device.deviceName,
          platform: device.devicePlatform,
          workspacePath: device.workspacePath,
          online: device.deviceRevoked
            ? false
            : device.deviceLocal
              ? true
              : await deviceClient.isOnline(device.deviceId).catch(() => false),
        })),
      );
      const router = new DeviceToolRouter({
        local: tools,
        devices: deviceTargets,
        primaryDeviceId: primaryDevice?.deviceId ?? localDeviceId(""),
        localDeviceIds: new Set(
          mounted.filter((device) => device.deviceLocal).map((device) => device.deviceId),
        ),
        remote: deviceClient,
      });
      // MCP tools configured for this workspace (merged next to the built-in tools).
      const mcpScope = this.options.mcp
        ? await this.options.mcp.prepare(thread.workspacePath).catch((error) => {
            console.error("[worker] mcp prepare failed:", error);
            return null;
          })
        : null;
      const executor = mcpScope && mcpScope.tools.length > 0 ? new McpToolExecutor(router, mcpScope) : router;
      const memories = await store
        .listMemoriesForPrompt(thread.workspaceId, memory.promptLimit, memory.promptMaxChars)
        .catch((error) => {
          console.error("[worker] load memories failed:", error);
          return [] as string[];
        });
      // AGENTS.md / CLAUDE.md instructions + SKILL.md catalog (read fresh on every run).
      const workspaceContext = await loadWorkspaceContext(thread.workspacePath).catch(() => ({
        instructions: [],
        skills: [],
      }));

      let outcome = await compaction.maybeCompact({
        run: fresh,
        thread,
        history,
        provider,
        signal: controller.signal,
      });

      const buildMessages = (): ModelMessage[] => {
        const contextMessage = buildContextMessage({
          conversationSummary: outcome.summary,
          memories,
          plan: thread.plan,
          permissionMode: fresh.permissionMode,
          instructions: workspaceContext.instructions,
          skills: workspaceContext.skills,
          mcpNotes: mcpScope?.notes ?? [],
        });
        const historyMessages = sanitizeHistory(
          history
            .filter((message) => message.ordinal > outcome.throughOrdinal)
            .map(toModelMessage)
            .filter((message): message is ModelMessage => message !== null),
        );
        return [
          {
            role: "system",
            content: buildSystemPrompt({
              workspacePath: thread.workspacePath,
              platform: process.platform,
              devices: deviceTargets,
              primaryDeviceId: primaryDevice?.deviceId,
              agentLabel: thread.agentLabel,
            }),
          },
          ...(contextMessage ? [contextMessage] : []),
          ...historyMessages,
        ];
      };

      const persistence: AgentLoopPersistence = {
        saveAssistantStep: ({ text, toolCalls, reasoning }) =>
          store.saveAssistantStep({
            threadId: thread.id,
            runId: run.id,
            text,
            toolCalls,
            reasoning,
          }),
        saveStepTraces: ({ stepId, tools }) => store.saveAssistantStepTraces(stepId, tools),
        saveToolResult: ({ toolCallId, name, content }) =>
          store.saveToolResult({
            threadId: thread.id,
            runId: run.id,
            toolCallId,
            name,
            content,
          }),
        spillToolOutput: async ({ toolName, content }) => {
          const id = await store.saveToolOutput({
            runId: run.id,
            threadId: thread.id,
            toolName,
            content,
          });
          return { id };
        },
      };

      const permissionMode = fresh.permissionMode;
      const permissions: AgentLoopPermissionPort = {
        request: async ({ toolName, args, risk }) => {
          const decision = decidePermission(permissionMode, toolName, args);
          if (decision.action === "allow") {
            await store.recordAudit({
              runId: run.id,
              threadId: thread.id,
              actor: "policy",
              action: "tool.allow",
              toolName,
              args,
              decision: "allow",
              reason: decision.reason,
            });
            return { approved: true, reason: decision.reason };
          }
          if (decision.action === "deny") {
            await store.recordAudit({
              runId: run.id,
              threadId: thread.id,
              actor: "policy",
              action: "tool.deny",
              toolName,
              args,
              decision: "deny",
              reason: decision.reason,
            });
            return { approved: false, reason: decision.reason };
          }

          const approval = await store.createApproval({
            runId: run.id,
            threadId: thread.id,
            toolName,
            args,
            risk,
          });
          await store.recordAudit({
            runId: run.id,
            threadId: thread.id,
            actor: "policy",
            action: "tool.ask",
            toolName,
            args,
            decision: "ask",
            reason: decision.reason,
          });
          await store.appendEvent(run.id, {
            type: "approval.requested",
            approvalId: approval.id,
            toolName,
            args: summarizeArgs(args),
            risk,
          });

          const deadline = Date.now() + approvalTimeoutMs;
          while (Date.now() < deadline) {
            if (controller.signal.aborted) {
              await store.expireApproval(approval.id, "运行已取消");
              return { approved: false, reason: "运行已取消" };
            }
            const current = await store.getApproval(approval.id);
            if (current && current.status !== "pending") {
              const approved = current.status === "approved";
              await store.appendEvent(run.id, {
                type: "approval.decided",
                approvalId: approval.id,
                approved,
                reason: current.reason,
              });
              await store.recordAudit({
                runId: run.id,
                threadId: thread.id,
                actor: "user",
                action: approved ? "approval.granted" : "approval.denied",
                toolName,
                args,
                decision: approved ? "allow" : "deny",
                reason: current.reason ?? undefined,
              });
              return {
                approved,
                reason: current.reason ?? (approved ? undefined : "用户拒绝了本次工具调用"),
              };
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
          }

          await store.expireApproval(approval.id, "审批超时");
          await store.appendEvent(run.id, {
            type: "approval.decided",
            approvalId: approval.id,
            approved: false,
            reason: "审批超时",
          });
          return { approved: false, reason: "审批超时，已拒绝" };
        },
      };

      const loop = new AgentLoop({
        provider,
        tools: executor,
        maxSteps,
        retry,
        toolOutputSpillChars,
      });

      const loopInput = {
        runId: run.id,
        threadId: thread.id,
        workspaceId: thread.workspaceId,
        workspacePath: thread.workspacePath,
        devices: deviceTargets,
        primaryDeviceId: primaryDevice?.deviceId,
        signal: controller.signal,
        persistence,
        permissions,
        emit: async (event: AgentLoopEvent) => {
          if (event.type === "message.delta") {
            partialText += event.delta;
            await deltas.push(event.delta);
            return;
          }
          await deltas.flush();
          await store.appendEvent(run.id, event);
        },
      };

      let result: AgentLoopResult;
      try {
        result = await loop.run({ ...loopInput, messages: buildMessages() });
      } catch (error) {
        if (
          error instanceof ModelRequestError &&
          error.code === "CONTEXT_WINDOW_EXCEEDED" &&
          partialText.length === 0
        ) {
          // The provider rejected the request before producing output. Force a
          // compaction of all answered history and retry the run once.
          outcome = await compaction.maybeCompact({
            run: fresh,
            thread,
            history,
            provider,
            signal: controller.signal,
            force: true,
          });
          if (outcome.compacted) {
            result = await loop.run({ ...loopInput, messages: buildMessages() });
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }

      const stopReason = result.stopReason;
      const finalContent =
        result.content.trim() ||
        (stopReason === "max_steps" ? "已达到最大推理步数，本次运行已停止。" : result.content);
      const meta: AssistantMeta = {
        model: modelName,
        steps: result.steps,
        tools: result.tools,
        ...(result.reasoning ? { reasoning: result.reasoning } : {}),
        ...(stopReason ? { stopReason } : {}),
      };

      await deltas.flush();
      const completed = await store.finalizeCompletedRun(
        run.id,
        thread.id,
        finalContent,
        result.usage,
        meta,
      );
      if (completed) return; // completed status + terminal event committed atomically

      // The cancel route won the race while the model call was finishing.
      const current = await store.getRun(run.id);
      if (current?.status === "cancelled") {
        await store
          .finalizeCancelledRun({
            runId: run.id,
            threadId: thread.id,
            content: result.content,
            usage: result.usage,
            meta,
          })
          .catch((error) => console.error("[worker] finalize cancelled run failed:", error));
      }
    } catch (error) {
      const aborted = controller.signal.aborted;
      const current = await store.getRun(run.id).catch(() => null);

      if (aborted && current?.status === "cancelled") {
        const meta: AssistantMeta = { model: modelName, tools: [] };
        await deltas.flush().catch(() => undefined);
        await store
          .finalizeCancelledRun({
            runId: run.id,
            threadId: run.threadId,
            content: partialText,
            usage: emptyUsage,
            meta,
          })
          .catch((cancelError) =>
            console.error("[worker] finalize cancelled run failed:", cancelError),
          );
        return;
      }

      let message = error instanceof Error ? error.message : String(error);
      if (aborted && !this.running) {
        message = "引擎进程正在关闭，本次运行已中断";
      } else if (error instanceof RunCancelledError) {
        message = "运行已取消";
      }
      // failRun commits the failed status and run.failed event together.
      await deltas.flush().catch(() => undefined);
      await store.failRun(run.id, message).catch(() => null);
      console.error(`[worker] run ${run.id} failed: ${message}`);
    } finally {
      if (watcher) clearInterval(watcher);
      await deltas.dispose();
      this.active.delete(run.id);
      const settled = this.options.onRunSettled?.(run);
      await settled?.catch((error) => console.error("[worker] onRunSettled failed:", error));
    }
  }
}
