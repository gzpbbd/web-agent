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
  DEEPSEEK_API_KEY: z
    .string()
    .trim()
    .min(1, "DEEPSEEK_API_KEY 未配置：请把本机 DeepSeek key 写入 .env"),
  DEEPSEEK_BASE_URL: z.string().url().default("https://api.deepseek.com"),
  DEEPSEEK_MODEL: z.string().trim().min(1).default("deepseek-flash"),
  DEEPSEEK_MODEL_LABEL: z.string().trim().min(1).default("DeepSeek-V4.1-Flash"),
  WORKSPACES_ROOT: z.string().trim().min(1).default("data/workspaces"),
});

export interface AdminEnv {
  host: string;
  port: number;
  databaseUrl: string;
  engineUrl: string;
  engineInternalToken: string;
  deepseekApiKey: string;
  deepseekBaseUrl: string;
  deepseekModel: string;
  deepseekModelLabel: string;
  workspacesRoot: string;
}

export function loadAdminEnv(raw: NodeJS.ProcessEnv = process.env): AdminEnv {
  const parsed = envSchema.parse(raw);
  return {
    host: parsed.ADMIN_HOST,
    port: parsed.ADMIN_PORT,
    databaseUrl: parsed.DATABASE_URL,
    engineUrl: parsed.ENGINE_URL,
    engineInternalToken: parsed.ENGINE_INTERNAL_TOKEN,
    deepseekApiKey: parsed.DEEPSEEK_API_KEY,
    deepseekBaseUrl: parsed.DEEPSEEK_BASE_URL,
    deepseekModel: parsed.DEEPSEEK_MODEL,
    deepseekModelLabel: parsed.DEEPSEEK_MODEL_LABEL,
    workspacesRoot: path.isAbsolute(parsed.WORKSPACES_ROOT)
      ? path.normalize(parsed.WORKSPACES_ROOT)
      : path.resolve(ROOT, parsed.WORKSPACES_ROOT),
  };
}
