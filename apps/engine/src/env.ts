import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const envFile = path.join(ROOT, ".env");
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

const envSchema = z.object({
  ENGINE_HOST: z.string().default("127.0.0.1"),
  ENGINE_PORT: z.coerce.number().int().positive().default(4100),
  DATABASE_URL: z
    .string()
    .default("postgresql://webagent:webagent@127.0.0.1:5432/webagent"),
  ENGINE_INTERNAL_TOKEN: z.string().min(1).default("dev-internal-token"),
  MODEL_PROVIDER: z.enum(["demo", "openai"]).default("demo"),
  MODEL_LABEL: z.string().optional(),
  MODEL_BASE_URL: z.string().default("https://api.openai.com/v1"),
  MODEL_API_KEY: z.string().default(""),
  MODEL_NAME: z.string().default("gpt-4o-mini"),
  MODEL_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  DEMO_STREAM_DELAY_MS: z.coerce.number().int().min(0).default(18),
  AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(20).default(6),
  ENGINE_WORKER_POLL_MS: z.coerce.number().int().min(10).default(80),
  ENGINE_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(1),
});

export interface EngineEnv {
  host: string;
  port: number;
  databaseUrl: string;
  internalToken: string;
  modelProvider: "demo" | "openai";
  modelLabel?: string;
  modelBaseUrl: string;
  modelApiKey: string;
  modelName: string;
  modelTimeoutMs: number;
  demoStreamDelayMs: number;
  agentMaxSteps: number;
  workerPollMs: number;
  workerConcurrency: number;
}

export function loadEngineEnv(raw: NodeJS.ProcessEnv = process.env): EngineEnv {
  const parsed = envSchema.parse(raw);
  return {
    host: parsed.ENGINE_HOST,
    port: parsed.ENGINE_PORT,
    databaseUrl: parsed.DATABASE_URL,
    internalToken: parsed.ENGINE_INTERNAL_TOKEN,
    modelProvider: parsed.MODEL_PROVIDER,
    modelLabel: parsed.MODEL_LABEL,
    modelBaseUrl: parsed.MODEL_BASE_URL,
    modelApiKey: parsed.MODEL_API_KEY,
    modelName: parsed.MODEL_NAME,
    modelTimeoutMs: parsed.MODEL_TIMEOUT_MS,
    demoStreamDelayMs: parsed.DEMO_STREAM_DELAY_MS,
    agentMaxSteps: parsed.AGENT_MAX_STEPS,
    workerPollMs: parsed.ENGINE_WORKER_POLL_MS,
    workerConcurrency: parsed.ENGINE_WORKER_CONCURRENCY,
  };
}
