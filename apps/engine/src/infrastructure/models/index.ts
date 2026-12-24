import type { EngineModelConfig } from "@web-agent/contracts";
import type { ModelProvider } from "../../domain/model.ts";
import type { HttpLogRecorder } from "../logging/http-log.ts";
import { OpenAICompatibleProvider } from "./openai.ts";

export interface ModelProviderContext {
  runId: string;
  threadId: string;
  httpLog?: HttpLogRecorder;
}

/** Builds the OpenAI-compatible adapter from the model snapshot of a run. */
export function createModelProvider(
  config: EngineModelConfig,
  timeoutMs: number,
  context: ModelProviderContext,
): ModelProvider {
  return new OpenAICompatibleProvider({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    timeoutMs,
    httpLog: context.httpLog?.isEnabled
      ? { recorder: context.httpLog, runId: context.runId, threadId: context.threadId }
      : undefined,
  });
}
