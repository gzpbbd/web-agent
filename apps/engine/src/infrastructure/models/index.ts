import type { EngineModelConfig } from "@web-agent/contracts";
import type { ModelProvider } from "../../domain/model.ts";
import { OpenAICompatibleProvider } from "./openai.ts";

/** Builds the OpenAI-compatible adapter from the model snapshot of a run. */
export function createModelProvider(
  config: EngineModelConfig,
  timeoutMs: number,
): ModelProvider {
  return new OpenAICompatibleProvider({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    timeoutMs,
  });
}
