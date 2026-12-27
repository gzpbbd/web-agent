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
  // ---- v6 账号 ----
  /** 登录会话有效期（天）。 */
  ADMIN_SESSION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** 公网 https 部署时置 true：会话 cookie 只走 HTTPS。 */
  ADMIN_COOKIE_SECURE: z
    .string()
    .optional()
    .transform((value) => value === "true" || value === "1"),
  /** 兼容脚本/测试：允许 x-user-id 头直接指定用户（生产环境建议 false）。 */
  ADMIN_ALLOW_HEADER_AUTH: z
    .string()
    .optional()
    .transform((value) => value !== "false" && value !== "0"),
  /** 有 SMTP 就真发验证码邮件；没有时验证码直接回显在接口响应里（本地/演示模式）。 */
  SMTP_HOST: z.string().trim().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  SMTP_SECURE: z
    .string()
    .optional()
    .transform((value) => value !== "false" && value !== "0"),
  SMTP_USER: z.string().trim().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().trim().default("web-agent <no-reply@web-agent.local>"),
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
  sessionDays: number;
  cookieSecure: boolean;
  allowHeaderAuth: boolean;
  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string | null;
    pass: string | null;
    from: string;
  } | null;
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
    sessionDays: parsed.ADMIN_SESSION_DAYS,
    cookieSecure: parsed.ADMIN_COOKIE_SECURE,
    allowHeaderAuth: parsed.ADMIN_ALLOW_HEADER_AUTH,
    smtp: parsed.SMTP_HOST
      ? {
          host: parsed.SMTP_HOST,
          port: parsed.SMTP_PORT,
          secure: parsed.SMTP_SECURE,
          user: parsed.SMTP_USER || null,
          pass: parsed.SMTP_PASS ?? null,
          from: parsed.MAIL_FROM,
        }
      : null,
  };
}
