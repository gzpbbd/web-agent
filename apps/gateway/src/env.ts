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
  GATEWAY_HOST: z.string().default("127.0.0.1"),
  GATEWAY_PORT: z.coerce.number().int().positive().default(4200),
  DATABASE_URL: z
    .string()
    .default("postgresql://webagent:webagent@127.0.0.1:5432/webagent"),
  REDIS_URL: z.string().default("redis://127.0.0.1:6379"),
  // 必须与引擎的 DEVICE_TOKEN_SECRET 一致
  DEVICE_TOKEN_SECRET: z.string().min(1).default("dev-device-secret"),
  ROUTE_TTL_SECONDS: z.coerce.number().int().positive().default(30),
});

export interface GatewayEnv {
  host: string;
  port: number;
  databaseUrl: string;
  redisUrl: string;
  deviceTokenSecret: string;
  routeTtlSeconds: number;
}

export function loadGatewayEnv(raw: NodeJS.ProcessEnv = process.env): GatewayEnv {
  const parsed = envSchema.parse(raw);
  if (raw.NODE_ENV === "production" && parsed.DEVICE_TOKEN_SECRET === "dev-device-secret") {
    throw new Error("[gateway] 生产环境必须把 DEVICE_TOKEN_SECRET 换成随机值（不能用 dev 默认值）");
  }
  return {
    host: parsed.GATEWAY_HOST,
    port: parsed.GATEWAY_PORT,
    databaseUrl: parsed.DATABASE_URL,
    redisUrl: parsed.REDIS_URL,
    deviceTokenSecret: parsed.DEVICE_TOKEN_SECRET,
    routeTtlSeconds: parsed.ROUTE_TTL_SECONDS,
  };
}
