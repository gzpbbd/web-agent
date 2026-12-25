import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** Absolute path of the repository this process runs from (monorepo root). */
export const ADMIN_REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const envFile = path.join(ADMIN_REPO_ROOT, ".env");
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

const envSchema = z.object({
  ADMIN_HOST: z.string().default("127.0.0.1"),
  ADMIN_PORT: z.coerce.number().int().positive().default(4300),
  DATABASE_URL: z
    .string()
    .default("postgresql://webagent:webagent@127.0.0.1:5432/webagent"),
  ENGINE_URL: z.string().default("http://127.0.0.1:4100"),
  ENGINE_INTERNAL_TOKEN: z.string().min(1).default("dev-internal-token"),
  // Only used to print the Runner connect command for the device gateway.
  GATEWAY_PORT: z.coerce.number().int().positive().default(4200),
  // Public wss:// address of the gateway behind a reverse proxy; empty in local dev.
  GATEWAY_PUBLIC_URL: z.union([z.literal(""), z.string().url()]).optional(),
});

export interface AdminEnv {
  host: string;
  port: number;
  databaseUrl: string;
  engineUrl: string;
  engineInternalToken: string;
  gatewayPort: number;
  /** 公网网关地址（如 wss://agent.example.com/runner），本地开发时为 null。 */
  gatewayPublicUrl: string | null;
}

export function loadAdminEnv(raw: NodeJS.ProcessEnv = process.env): AdminEnv {
  const parsed = envSchema.parse(raw);
  return {
    host: parsed.ADMIN_HOST,
    port: parsed.ADMIN_PORT,
    databaseUrl: parsed.DATABASE_URL,
    engineUrl: parsed.ENGINE_URL,
    engineInternalToken: parsed.ENGINE_INTERNAL_TOKEN,
    gatewayPort: parsed.GATEWAY_PORT,
    gatewayPublicUrl: parsed.GATEWAY_PUBLIC_URL ? parsed.GATEWAY_PUBLIC_URL.replace(/\/+$/, "") : null,
  };
}
