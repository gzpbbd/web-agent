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
  // 引擎 ↔ 网关 之间的设备调用总线
  REDIS_URL: z.string().default("redis://127.0.0.1:6379"),
  // 签发 / 校验 Runner 设备凭证的共享密钥（网关必须使用同一个值）
  DEVICE_TOKEN_SECRET: z.string().min(1).default("dev-device-secret"),
  REMOTE_TOOL_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  ENGINE_INTERNAL_TOKEN: z.string().min(1).default("dev-internal-token"),
  MODEL_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),
  AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(20).default(10),
  ENGINE_WORKER_POLL_MS: z.coerce.number().int().min(10).default(80),
  ENGINE_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(1),
  COMPACT_THRESHOLD_RATIO: z.coerce.number().min(0.1).max(0.95).default(0.8),
  COMPACT_RESERVE_TOKENS: z.coerce.number().int().min(0).default(8_192),
  COMPACT_RETAIN_MESSAGES: z.coerce.number().int().min(0).max(50).default(6),
  COMPACT_TRIGGER_TOKENS: z.coerce.number().int().min(0).default(0),
  MEMORY_PROMPT_LIMIT: z.coerce.number().int().min(1).max(50).default(12),
  MEMORY_PROMPT_MAX_CHARS: z.coerce.number().int().min(200).max(20_000).default(4_000),
  HTTP_LOG_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true" || value === "1"),
  HTTP_LOG_MAX_BODY_CHARS: z.coerce.number().int().min(256).max(1_000_000).default(65_536),
  HTTP_LOG_RETENTION_DAYS: z.coerce.number().int().min(0).max(365).default(7),
});

export interface EngineEnv {
  host: string;
  port: number;
  databaseUrl: string;
  redisUrl: string;
  deviceTokenSecret: string;
  remoteToolTimeoutMs: number;
  internalToken: string;
  modelTimeoutMs: number;
  agentMaxSteps: number;
  workerPollMs: number;
  workerConcurrency: number;
  compactThresholdRatio: number;
  compactReserveTokens: number;
  compactRetainMessages: number;
  compactTriggerTokens: number;
  memoryPromptLimit: number;
  memoryPromptMaxChars: number;
  httpLogEnabled: boolean;
  httpLogMaxBodyChars: number;
  httpLogRetentionDays: number;
}

export function loadEngineEnv(raw: NodeJS.ProcessEnv = process.env): EngineEnv {
  const parsed = envSchema.parse(raw);
  return {
    host: parsed.ENGINE_HOST,
    port: parsed.ENGINE_PORT,
    databaseUrl: parsed.DATABASE_URL,
    redisUrl: parsed.REDIS_URL,
    deviceTokenSecret: parsed.DEVICE_TOKEN_SECRET,
    remoteToolTimeoutMs: parsed.REMOTE_TOOL_TIMEOUT_MS,
    internalToken: parsed.ENGINE_INTERNAL_TOKEN,
    modelTimeoutMs: parsed.MODEL_TIMEOUT_MS,
    agentMaxSteps: parsed.AGENT_MAX_STEPS,
    workerPollMs: parsed.ENGINE_WORKER_POLL_MS,
    workerConcurrency: parsed.ENGINE_WORKER_CONCURRENCY,
    compactThresholdRatio: parsed.COMPACT_THRESHOLD_RATIO,
    compactReserveTokens: parsed.COMPACT_RESERVE_TOKENS,
    compactRetainMessages: parsed.COMPACT_RETAIN_MESSAGES,
    compactTriggerTokens: parsed.COMPACT_TRIGGER_TOKENS,
    memoryPromptLimit: parsed.MEMORY_PROMPT_LIMIT,
    memoryPromptMaxChars: parsed.MEMORY_PROMPT_MAX_CHARS,
    httpLogEnabled: parsed.HTTP_LOG_ENABLED,
    httpLogMaxBodyChars: parsed.HTTP_LOG_MAX_BODY_CHARS,
    httpLogRetentionDays: parsed.HTTP_LOG_RETENTION_DAYS,
  };
}
