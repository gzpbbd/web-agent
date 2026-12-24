import type { AssistantMeta, EngineModelConfig, TokenUsage } from "@web-agent/contracts";
import { AgentLoop, RunCancelledError } from "../domain/agent-loop.ts";
import type { ModelMessage, ModelProvider } from "../domain/model.ts";
import {
  appendToolEvidence,
  buildCompactionMessages,
  planCompaction,
} from "../domain/compaction.ts";
import { buildSystemPrompt } from "../domain/system-prompt.ts";
import type { ToolRegistry } from "../domain/tools.ts";
import type { AgentDeviceTarget } from "../domain/system-prompt.ts";
import { DeviceToolRouter, type DeviceInvokePort } from "./device-router.ts";
import type { EngineStore, RunRecord } from "../infrastructure/persistence/store.ts";
import { localDeviceId } from "../infrastructure/persistence/store.ts";
import { DeltaBatcher } from "./delta-batcher.ts";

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
  compaction: {
    thresholdRatio: number;
    reserveTokens: number;
    retainMessages: number;
    triggerTokens: number;
  };
  memory: {
    promptLimit: number;
    promptMaxChars: number;
  };
}

const emptyUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

/**
 * DB-backed run executor.
 *
 * Every engine process runs one or more loops; a run is claimed with
 * `FOR UPDATE SKIP LOCKED`, so adding engine instances adds throughput without
 * sticky sessions or shared memory. All observable state goes to PostgreSQL.
 */
export class RunWorker {
  private running = false;
  private loops: Promise<void>[] = [];
  private readonly active = new Map<string, AbortController>();
  private readonly wakeResolvers = new Set<() => void>();

  constructor(private readonly options: RunWorkerOptions) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    for (let i = 0; i < this.options.concurrency; i += 1) {
      this.loops.push(this.loop());
    }
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const controller of this.active.values()) controller.abort();
    this.wake();
    await Promise.allSettled(this.loops);
    this.loops = [];
  }

  /** Abort the in-process worker task immediately after a cancel request. */
  abortActive(runId: string): void {
    this.active.get(runId)?.abort();
  }

  /** Wake idle pollers so a newly queued run starts right away. */
  wake(): void {
    for (const resolve of [...this.wakeResolvers]) resolve();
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
        run = await store.claimNextRun();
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
    const { store, tools, deviceClient, maxSteps, providerFactory } = this.options;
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

      // The model config is a snapshot stored on the run: each message can use
      // a different user-config model while the engine stays stateless.
      provider = providerFactory(fresh.modelConfig, { runId: run.id, threadId: thread.id });

      await store.appendEvent(run.id, { type: "run.started", model: modelName });

      // Cross-instance cancellation: the HTTP route writes "cancelled" to the
      // database; any worker notices on its next poll and aborts the stream.
      // Start it before compaction so a long summarization call is cancellable.
      watcher = setInterval(() => {
        void store
          .getRun(run.id)
          .then((current) => {
            if (!this.running || current?.status === "cancelled") {
              controller.abort();
            }
          })
          .catch(() => undefined);
      }, 250);
      watcher.unref?.();

      const history = await store.listMessages(thread.id);
      // Devices mounted in this thread decide where each tool call runs.
      const mounted = await store.listThreadDevices(thread.id);
      const primaryDevice = mounted.find((device) => device.isPrimary) ?? mounted[0];
      const deviceTargets: AgentDeviceTarget[] = mounted.map((device) => ({
        id: device.deviceId,
        name: device.deviceName,
        platform: device.devicePlatform,
        workspacePath: device.workspacePath,
      }));
      const router = new DeviceToolRouter({
        local: tools,
        devices: deviceTargets,
        primaryDeviceId: primaryDevice?.deviceId ?? localDeviceId(""),
        localDeviceIds: new Set(mounted.filter((d) => d.deviceLocal).map((d) => d.deviceId)),
        remote: deviceClient,
      });
      const memories = await store
        .listMemoriesForPrompt(
          thread.workspaceId,
          this.options.memory.promptLimit,
          this.options.memory.promptMaxChars,
        )
        .catch((error) => {
          console.error("[worker] load memories failed:", error);
          return [] as string[];
        });

      let summary = thread.compactionSummary;
      let throughOrdinal = thread.compactedThroughOrdinal;
      const contextWindow = fresh.modelConfig.contextWindow ?? 128_000;
      const thresholdTokens =
        this.options.compaction.triggerTokens > 0
          ? this.options.compaction.triggerTokens
          : Math.max(
              1,
              Math.floor(contextWindow * this.options.compaction.thresholdRatio) -
                this.options.compaction.reserveTokens,
            );
      const plan = planCompaction(
        history.map((message) => ({
          ordinal: message.ordinal,
          role: message.role,
          content:
            message.role === "assistant"
              ? appendToolEvidence(message.content, message.meta?.tools)
              : message.content,
        })),
        {
          thresholdTokens,
          retainMessages: this.options.compaction.retainMessages,
          compactedThroughOrdinal: throughOrdinal,
        },
      );
      if (plan) {
        try {
          let compacted = "";
          const compactionStream = provider.stream({
            messages: buildCompactionMessages({
              systemPrompt: buildSystemPrompt({
                workspacePath: thread.workspacePath,
                platform: process.platform,
              }),
              previousSummary: summary,
              toCompact: plan.toCompact,
            }),
            tools: [],
            signal: controller.signal,
          });
          for await (const part of compactionStream) {
            if (part.type === "text_delta") compacted += part.delta;
          }
          if (compacted.trim()) {
            summary = compacted.trim();
            throughOrdinal = plan.throughOrdinal;
            await store.updateThreadCompaction(thread.id, summary, throughOrdinal);
            await store.appendEvent(run.id, {
              type: "context.compacted",
              fromOrdinal: plan.toCompact[0]!.ordinal,
              toOrdinal: plan.throughOrdinal,
              summaryChars: summary.length,
              beforeTokens: plan.beforeTokens,
            });
          }
        } catch (error) {
          if (controller.signal.aborted) throw error;
          console.error(`[worker] compaction failed for run ${run.id}:`, error);
        }
      }

      const messages: ModelMessage[] = [
        {
          role: "system",
          content: buildSystemPrompt({
            workspacePath: thread.workspacePath,
            platform: process.platform,
            devices: deviceTargets,
            primaryDeviceId: primaryDevice?.deviceId,
            conversationSummary: summary,
            memories,
          }),
        },
        ...history
          .filter((message) => message.ordinal > throughOrdinal)
          .map((message) => ({
            role: message.role,
            content: message.content,
          })),
      ];

      const loop = new AgentLoop({ provider, tools: router, maxSteps });
      const result = await loop.run({
        runId: run.id,
        threadId: thread.id,
        workspaceId: thread.workspaceId,
        workspacePath: thread.workspacePath,
        devices: deviceTargets,
        primaryDeviceId: primaryDevice?.deviceId,
        messages,
        signal: controller.signal,
        emit: async (event) => {
          if (event.type === "message.delta") {
            partialText += event.delta;
            await deltas.push(event.delta);
            return;
          }
          await deltas.flush();
          await store.appendEvent(run.id, event);
        },
      });

      const usage: TokenUsage = result.usage;
      const meta: AssistantMeta = {
        model: modelName,
        steps: result.steps,
        tools: result.tools,
      };

      await deltas.flush();
      const completed = await store.finalizeCompletedRun(
        run.id,
        thread.id,
        result.content,
        usage,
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
            usage,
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
    }
  }
}
