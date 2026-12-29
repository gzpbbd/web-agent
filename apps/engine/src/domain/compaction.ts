import type { ModelMessage } from "./model.ts";

/**
 * Prompt adapted from dsh's compaction instruction. Kept in English because
 * both supported models follow English structural instructions more reliably.
 */
export const COMPACTION_INSTRUCTION = [
  "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",
  "",
  "Include:",
  "- Current progress and key decisions made",
  "- Important context, constraints, or user preferences",
  "- What remains to be done (clear next steps)",
  "- Any critical data, examples, or references needed to continue",
  "",
  "Be concise, structured, and focused on helping the next LLM seamlessly continue the work.",
  "- Output only the checkpoint text: do not call any tool.",
  "- If the conversation contains an earlier <compacted-summary> block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.",
  "",
].join("\n");

export interface CompactionToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface CompactionMessage {
  ordinal: number;
  role: "user" | "assistant" | "tool";
  content: string;
  toolCalls?: CompactionToolCall[];
  toolCallId?: string | null;
  name?: string | null;
  /** assistant 的思考原文；thinking 模型回放时必须一并带上。 */
  reasoning?: string;
}

export interface CompactionPlan {
  toCompact: CompactionMessage[];
  retained: CompactionMessage[];
  throughOrdinal: number;
  beforeTokens: number;
}

export interface CompactionOptions {
  /** Compact when the active (not yet summarized) history reaches this size. */
  thresholdTokens: number;
  /** How many of the most recent answered messages stay verbatim. */
  retainMessages: number;
  /** Messages at or below this ordinal are already covered by `compaction_summary`. */
  compactedThroughOrdinal: number;
}

const ASCII_CHARS_PER_TOKEN = 4;
const MESSAGE_OVERHEAD_TOKENS = 4;
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function textTokens(text: string): number {
  let tokens = 0;
  for (const char of text) tokens += CJK.test(char) ? 1 : 1 / ASCII_CHARS_PER_TOKEN;
  return tokens;
}

/**
 * Cheap token estimate used for the pressure check: ASCII at ~4 chars/token,
 * CJK at ~1 token/char (the heuristic dsh's token meter also uses, with the
 * CJK correction applied), plus a small per-message overhead.
 */
export function estimateTokens(messages: readonly CompactionMessage[]): number {
  let tokens = 0;
  for (const message of messages) {
    tokens += MESSAGE_OVERHEAD_TOKENS;
    tokens += textTokens(message.content);
    tokens += message.role.length / ASCII_CHARS_PER_TOKEN;
    for (const call of message.toolCalls ?? []) {
      tokens += call.name.length / ASCII_CHARS_PER_TOKEN;
      tokens += textTokens(call.arguments);
    }
    if (message.reasoning) tokens += textTokens(message.reasoning);
  }
  return Math.ceil(tokens);
}

/**
 * Selects the oldest answered history to summarize, keeping the latest
 * `retainMessages` messages verbatim and never touching the current (last)
 * user message. The split always lands on a user-message boundary so a
 * tool_call and its tool results stay together. With `retainMessages <= 0`
 * the whole answered history is compacted (overflow recovery).
 */
export function planCompaction(
  messages: readonly CompactionMessage[],
  options: CompactionOptions,
): CompactionPlan | null {
  if (messages.length === 0) return null;
  const last = messages[messages.length - 1]!;
  // The worker always builds history ending with the current user prompt.
  if (last.role !== "user") return null;

  const active = messages.filter((m) => m.ordinal > options.compactedThroughOrdinal);
  const beforeTokens = estimateTokens(active);
  if (beforeTokens < options.thresholdTokens) return null;

  const history = active.slice(0, -1);
  if (history.length === 0) return null;
  // Never summarize an unanswered user message.
  if (!history.some((m) => m.role === "assistant" || m.role === "tool")) return null;

  let split = history.length;
  if (options.retainMessages > 0) {
    split = history.length;
    let retained = 0;
    while (split > 0 && retained < options.retainMessages) {
      split -= 1;
      retained += 1;
    }
    // Move the split back to a user-message start so the retained tail is a
    // sequence of complete turns.
    while (split > 0 && history[split]!.role !== "user") split -= 1;
    if (split === 0) return null;
  }

  const toCompact = history.slice(0, split);
  if (toCompact.length === 0) return null;

  return {
    toCompact,
    retained: history.slice(split),
    throughOrdinal: toCompact[toCompact.length - 1]!.ordinal,
    beforeTokens,
  };
}

/**
 * Replays the span being compacted as a normal conversation and appends the
 * summarization instruction as the final user message. Reusing the original
 * prefix keeps the auxiliary call cache-friendly for the provider.
 */
export function buildCompactionMessages(input: {
  systemPrompt: string;
  previousSummary: string | null;
  toCompact: readonly CompactionMessage[];
}): ModelMessage[] {
  const messages: ModelMessage[] = [{ role: "system", content: input.systemPrompt }];
  for (const message of input.toCompact) {
    if (message.role === "assistant" && message.toolCalls?.length) {
      messages.push({
        role: "assistant",
        content: message.content,
        toolCalls: message.toolCalls,
        reasoningContent: message.reasoning,
      });
    } else if (message.role === "assistant") {
      messages.push({
        role: "assistant",
        content: message.content,
        reasoningContent: message.reasoning,
      });
    } else if (message.role === "tool") {
      messages.push({
        role: "tool",
        toolCallId: message.toolCallId ?? "",
        name: message.name ?? undefined,
        content: message.content,
      });
    } else {
      messages.push({ role: message.role, content: message.content });
    }
  }
  const previous = input.previousSummary?.trim()
    ? `<previous-summary>\n${input.previousSummary.trim()}\n</previous-summary>\n\n`
    : "";
  messages.push({ role: "user", content: `${previous}${COMPACTION_INSTRUCTION}` });
  return messages;
}
