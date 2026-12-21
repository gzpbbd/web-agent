import type { ModelMessage, ModelUsage } from "../../domain/model.ts";

/** Rough, local-only estimate used by the demo model and as a fallback. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 2));
}

export function estimatePromptTokens(messages: ModelMessage[]): number {
  return messages.reduce((total, message) => {
    let size = message.content.length + 8;
    if (message.toolCalls?.length) {
      size += JSON.stringify(message.toolCalls).length;
    }
    return total + Math.ceil(size / 2);
  }, 0);
}

export function makeUsage(promptTokens: number, completionTokens: number): ModelUsage {
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

export interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export function normalizeUsage(raw: RawUsage): ModelUsage {
  const promptTokens = Number(raw.prompt_tokens ?? 0) || 0;
  const completionTokens = Number(raw.completion_tokens ?? 0) || 0;
  const totalTokens = Number(raw.total_tokens ?? promptTokens + completionTokens) || 0;
  return { promptTokens, completionTokens, totalTokens };
}

export function zeroUsage(): ModelUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}
