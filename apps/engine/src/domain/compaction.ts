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

export interface CompactionMessage {
  ordinal: number;
  role: "user" | "assistant";
  content: string;
}

/**
 * Appends a compact tool-call trace to an assistant message before it is fed
 * to the summarizer. Persisted messages only hold the final text; without this
 * the summary would not know which tools actually ran and might call a
 * verified result "unverified".
 */
export function appendToolEvidence(
  content: string,
  tools: readonly { name: string; ok: boolean; resultPreview?: string }[] | undefined,
): string {
  if (!tools || tools.length === 0) return content;
  const lines = tools.map((tool) => {
    const preview = (tool.resultPreview ?? "").replace(/\s+/g, " ").slice(0, 200);
    return `- ${tool.name} ${tool.ok ? "ok" : "failed"}: ${preview}`;
  });
  return `${content}\n[tool calls]\n${lines.join("\n")}`;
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

/**
 * Cheap token estimate used for the pressure check: ASCII at ~4 chars/token,
 * CJK at ~1 token/char (the heuristic dsh's token meter also uses, with the
 * CJK correction applied), plus a small per-message overhead.
 */
export function estimateTokens(
  messages: readonly { role: string; content: string }[],
): number {
  let tokens = 0;
  for (const message of messages) {
    tokens += MESSAGE_OVERHEAD_TOKENS;
    for (const char of message.content) {
      tokens += CJK.test(char) ? 1 : 1 / ASCII_CHARS_PER_TOKEN;
    }
    tokens += message.role.length / ASCII_CHARS_PER_TOKEN;
  }
  return Math.ceil(tokens);
}

/**
 * Selects the oldest answered history to summarize, keeping the latest
 * `retainMessages` answered messages verbatim and never touching the current
 * (last) user message. Returns null when compaction is not needed or there is
 * nothing safe to compact.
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

  const history = messages
    .slice(0, -1)
    .filter((m) => m.ordinal > options.compactedThroughOrdinal);
  let answeredEnd = history.length - 1;
  while (answeredEnd >= 0 && history[answeredEnd]!.role !== "assistant") answeredEnd -= 1;
  if (answeredEnd < 0) return null;

  const compactable = history.slice(0, answeredEnd + 1);
  const retain = Math.max(0, Math.min(options.retainMessages, compactable.length - 1));
  // Never split a turn: the summarized span must end on an assistant reply,
  // otherwise a user message would be summarized without its answer.
  let split = compactable.length - retain;
  while (split > 0 && compactable[split - 1]!.role !== "assistant") split -= 1;
  if (split === 0) return null;
  const toCompact = compactable.slice(0, split);

  return {
    toCompact,
    retained: compactable.slice(split),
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
    messages.push({ role: message.role, content: message.content });
  }
  const previous = input.previousSummary?.trim()
    ? `<previous-summary>\n${input.previousSummary.trim()}\n</previous-summary>\n\n`
    : "";
  messages.push({ role: "user", content: `${previous}${COMPACTION_INSTRUCTION}` });
  return messages;
}
