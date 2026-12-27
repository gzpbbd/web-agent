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
  // 0 = 不限制（与 Codex / dsh 一致）；>0 时作为可选的成本闸门，到上限优雅停止。
  AGENT_MAX_STEPS: z.coerce.number().int().min(0).max(100_000).default(0),
  ENGINE_WORKER_POLL_MS: z.coerce.number().int().min(10).default(80),
  ENGINE_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(1),
  COMPACT_THRESHOLD_RATIO: z.coerce.number().min(0.1).max(0.95).default(0.8),
  COMPACT_RESERVE_TOKENS: z.coerce.number().int().min(0).default(8_192),
  COMPACT_RETAIN_MESSAGES: z.coerce.number().int().min(0).max(50).default(6),
  COMPACT_TRIGGER_TOKENS: z.coerce.number().int().min(0).default(0),
  COMPACT_MAX_FAILURES: z.coerce.number().int().min(1).max(20).default(3),
  MEMORY_PROMPT_LIMIT: z.coerce.number().int().min(1).max(50).default(12),
  MEMORY_PROMPT_MAX_CHARS: z.coerce.number().int().min(200).max(20_000).default(4_000),
  MODEL_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  MODEL_RETRY_BASE_MS: z.coerce.number().int().min(0).default(500),
  MODEL_RETRY_MAX_MS: z.coerce.number().int().min(0).default(10_000),
  MODEL_RETRY_JITTER: z.coerce.number().min(0).max(1).default(0.1),
  TOOL_OUTPUT_SPILL_CHARS: z.coerce.number().int().min(1024).max(1_000_000).default(8192),
  APPROVAL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3_600_000).default(300_000),
  RUN_LEASE_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  RUN_HEARTBEAT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  RUN_REAP_INTERVAL_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
  HTTP_LOG_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true" || value === "1"),
  // 按 1M token 上下文折算成字符：英文/代码最坏约 4 字符/token → ~4M 字符，留 20% 余量取 5M；
  // 中文实测约 2.5 字符/token（含 JSON 包装），5M 字符可容纳约 2M token。上限 10M。
  HTTP_LOG_MAX_BODY_CHARS: z.coerce.number().int().min(256).max(10_000_000).default(5_000_000),
  HTTP_LOG_RETENTION_DAYS: z.coerce.number().int().min(0).max(365).default(3),
  SCHEDULER_TICK_MS: z.coerce.number().int().min(1000).max(600_000).default(15_000),
  NODE_ENV: z.string().optional(),
  /** 公网部署默认关：引擎所在服务器本身不再作为「本机设备」暴露给用户。 */
  LOCAL_DEVICE_ENABLED: z
    .string()
    .optional()
    .transform((value) => (value === undefined ? true : value === "true" || value === "1")),
  /** 公网部署默认关：MCP stdio 会在引擎主机上 spawn 进程（用户的工作区配置可触发）。 */
  MCP_ENABLED: z
    .string()
    .optional()
    .transform((value) => (value === undefined ? true : value === "true" || value === "1")),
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
  compactMaxFailures: number;
  memoryPromptLimit: number;
  memoryPromptMaxChars: number;
  modelMaxAttempts: number;
  modelRetryBaseMs: number;
  modelRetryMaxMs: number;
  modelRetryJitter: number;
  toolOutputSpillChars: number;
  approvalTimeoutMs: number;
  runLeaseSeconds: number;
  runHeartbeatMs: number;
  runReapIntervalMs: number;
  httpLogEnabled: boolean;
  httpLogMaxBodyChars: number;
  httpLogRetentionDays: number;
  schedulerTickMs: number;
  production: boolean;
  localDeviceEnabled: boolean;
  mcpEnabled: boolean;
}

export function loadEngineEnv(raw: NodeJS.ProcessEnv = process.env): EngineEnv {
  const parsed = envSchema.parse(raw);
  const production = raw.NODE_ENV === "production";
  if (production) {
    if (parsed.ENGINE_INTERNAL_TOKEN === "dev-internal-token") {
      throw new Error("[engine] 生产环境必须把 ENGINE_INTERNAL_TOKEN 换成随机值（不能用 dev 默认值）");
    }
    if (parsed.DEVICE_TOKEN_SECRET === "dev-device-secret") {
      throw new Error("[engine] 生产环境必须把 DEVICE_TOKEN_SECRET 换成随机值（不能用 dev 默认值）");
    }
  }
  return {
    production,
    localDeviceEnabled: parsed.LOCAL_DEVICE_ENABLED,
    mcpEnabled: parsed.MCP_ENABLED,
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
    compactMaxFailures: parsed.COMPACT_MAX_FAILURES,
    memoryPromptLimit: parsed.MEMORY_PROMPT_LIMIT,
    memoryPromptMaxChars: parsed.MEMORY_PROMPT_MAX_CHARS,
    modelMaxAttempts: parsed.MODEL_MAX_ATTEMPTS,
    modelRetryBaseMs: parsed.MODEL_RETRY_BASE_MS,
    modelRetryMaxMs: parsed.MODEL_RETRY_MAX_MS,
    modelRetryJitter: parsed.MODEL_RETRY_JITTER,
    toolOutputSpillChars: parsed.TOOL_OUTPUT_SPILL_CHARS,
    approvalTimeoutMs: parsed.APPROVAL_TIMEOUT_MS,
    runLeaseSeconds: parsed.RUN_LEASE_SECONDS,
    runHeartbeatMs: parsed.RUN_HEARTBEAT_MS,
    runReapIntervalMs: parsed.RUN_REAP_INTERVAL_MS,
    httpLogEnabled: parsed.HTTP_LOG_ENABLED,
    httpLogMaxBodyChars: parsed.HTTP_LOG_MAX_BODY_CHARS,
    httpLogRetentionDays: parsed.HTTP_LOG_RETENTION_DAYS,
    schedulerTickMs: parsed.SCHEDULER_TICK_MS,
  };
}
