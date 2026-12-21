import type { EngineEnv } from "../../env.ts";
import type { ModelProvider } from "../../domain/model.ts";
import { DemoModelProvider } from "./demo.ts";
import { OpenAICompatibleProvider } from "./openai.ts";

export function createModelProvider(env: EngineEnv): ModelProvider {
  if (env.modelProvider === "openai") {
    return new OpenAICompatibleProvider({
      baseUrl: env.modelBaseUrl,
      apiKey: env.modelApiKey,
      model: env.modelName,
      timeoutMs: env.modelTimeoutMs,
      label: env.modelLabel ?? "OpenAI 兼容模型",
    });
  }
  return new DemoModelProvider(env.demoStreamDelayMs);
}
