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
  ADMIN_HOST: z.string().default("127.0.0.1"),
  ADMIN_PORT: z.coerce.number().int().positive().default(4300),
  DATABASE_URL: z
    .string()
    .default("postgresql://webagent:webagent@127.0.0.1:5432/webagent"),
  ENGINE_URL: z.string().default("http://127.0.0.1:4100"),
  ENGINE_INTERNAL_TOKEN: z.string().min(1).default("dev-internal-token"),
  WORKSPACE_NAME: z.string().default("web-agent"),
});

export interface AdminEnv {
  host: string;
  port: number;
  databaseUrl: string;
  engineUrl: string;
  engineInternalToken: string;
  workspaceName: string;
}

export function loadAdminEnv(raw: NodeJS.ProcessEnv = process.env): AdminEnv {
  const parsed = envSchema.parse(raw);
  return {
    host: parsed.ADMIN_HOST,
    port: parsed.ADMIN_PORT,
    databaseUrl: parsed.DATABASE_URL,
    engineUrl: parsed.ENGINE_URL,
    engineInternalToken: parsed.ENGINE_INTERNAL_TOKEN,
    workspaceName: parsed.WORKSPACE_NAME,
  };
}
