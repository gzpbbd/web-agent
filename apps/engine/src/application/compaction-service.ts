import type { MessageDto } from "@web-agent/contracts";
import {
  buildCompactionMessages,
  planCompaction,
  type CompactionMessage,
} from "../domain/compaction.ts";
import type { ModelProvider } from "../domain/model.ts";
import { buildSystemPrompt } from "../domain/system-prompt.ts";
import type { EngineStore, RunRecord, ThreadRecord } from "../infrastructure/persistence/store.ts";

export interface CompactionServiceOptions {
  store: EngineStore;
  thresholdRatio: number;
  reserveTokens: number;
  retainMessages: number;
  triggerTokens: number;
  maxFailures: number;
}

export interface CompactionInput {
  run: RunRecord;
  thread: ThreadRecord;
  /** Full history including tool steps (`listMessages(..., { includeToolSteps: true })`). */
  history: MessageDto[];
  provider: ModelProvider;
  signal: AbortSignal;
  /** Ignore the token threshold and compact the whole answered history. */
  force?: boolean;
}

export interface CompactionOutcome {
  summary: string | null;
  throughOrdinal: number;
  compacted: boolean;
}

function toCompactionMessage(message: MessageDto): CompactionMessage {
  return {
    ordinal: message.ordinal,
    role: message.role,
    content: message.content,
    toolCalls: message.toolCalls,
    toolCallId: message.toolCallId,
    name: message.name,
    reasoning: message.meta?.reasoning,
  };
}

/**
 * Summarizes older answered history into a checkpoint on the thread.
 *
 * - Pressure mode: only runs above the token threshold, keeps recent messages.
 * - Force mode: compacts the whole answered history (used after a context
 *   overflow error, before retrying the step once).
 * - A per-thread failure counter acts as a circuit breaker for automatic
 *   pressure compaction; a successful compaction resets it.
 */
export class CompactionService {
  constructor(private readonly options: CompactionServiceOptions) {}

  async maybeCompact(input: CompactionInput): Promise<CompactionOutcome> {
    const { run, thread, history, provider, signal } = input;
    const force = input.force ?? false;
    const reason = force ? "overflow" : "pressure";

    if (!force && thread.compactionFailures >= this.options.maxFailures) {
      return {
        summary: thread.compactionSummary,
        throughOrdinal: thread.compactedThroughOrdinal,
        compacted: false,
      };
    }

    const contextWindow = run.modelConfig.contextWindow ?? 128_000;
    const thresholdTokens = force
      ? 1
      : this.options.triggerTokens > 0
        ? this.options.triggerTokens
        : Math.max(
            1,
            Math.floor(contextWindow * this.options.thresholdRatio) -
              this.options.reserveTokens,
          );

    const plan = planCompaction(history.map(toCompactionMessage), {
      thresholdTokens,
      retainMessages: force ? 0 : this.options.retainMessages,
      compactedThroughOrdinal: thread.compactedThroughOrdinal,
    });
    if (!plan) {
      return {
        summary: thread.compactionSummary,
        throughOrdinal: thread.compactedThroughOrdinal,
        compacted: false,
      };
    }

    let summary = "";
    try {
      const stream = provider.stream({
        messages: buildCompactionMessages({
          systemPrompt: buildSystemPrompt({
            workspacePath: thread.workspacePath,
            platform: process.platform,
            agentLabel: thread.agentLabel,
          }),
          previousSummary: thread.compactionSummary,
          toCompact: plan.toCompact,
        }),
        tools: [],
        signal,
      });
      for await (const part of stream) {
        if (part.type === "text_delta") summary += part.delta;
      }
    } catch (error) {
      if (signal.aborted) throw error;
      await this.options.store
        .incrementThreadCompactionFailures(thread.id)
        .catch(() => undefined);
      console.error(`[worker] compaction failed for run ${run.id}:`, error);
      return {
        summary: thread.compactionSummary,
        throughOrdinal: thread.compactedThroughOrdinal,
        compacted: false,
      };
    }

    const text = summary.trim();
    if (!text) {
      await this.options.store
        .incrementThreadCompactionFailures(thread.id)
        .catch(() => undefined);
      return {
        summary: thread.compactionSummary,
        throughOrdinal: thread.compactedThroughOrdinal,
        compacted: false,
      };
    }

    await this.options.store.updateThreadCompaction(thread.id, text, plan.throughOrdinal);
    await this.options.store.appendEvent(run.id, {
      type: "context.compacted",
      fromOrdinal: plan.toCompact[0]!.ordinal,
      toOrdinal: plan.throughOrdinal,
      summaryChars: text.length,
      beforeTokens: plan.beforeTokens,
      reason,
    });
    return { summary: text, throughOrdinal: plan.throughOrdinal, compacted: true };
  }
}
