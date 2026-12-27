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

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((value) => (value === undefined ? fallback : value === "true" || value === "1"));

const DEV_INTERNAL_TOKEN = "dev-internal-token";

function envSchema(production: boolean) {
  return z.object({
    NODE_ENV: z.string().optional(),
    ADMIN_HOST: z.string().default("127.0.0.1"),
    ADMIN_PORT: z.coerce.number().int().positive().default(4300),
    DATABASE_URL: z.string().default("postgresql://webagent:webagent@127.0.0.1:5432/webagent"),
    ENGINE_URL: z.string().default("http://127.0.0.1:4100"),
    ENGINE_INTERNAL_TOKEN: z.string().min(1).default(DEV_INTERNAL_TOKEN),
    // Only used to print the Runner connect command for the device gateway.
    GATEWAY_PORT: z.coerce.number().int().positive().default(4200),
    // Public wss:// address of the gateway behind a reverse proxy; empty in local dev.
    GATEWAY_PUBLIC_URL: z.union([z.literal(""), z.string().url()]).optional(),
    // ---- v6 账号 ----
    ADMIN_SESSION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    /** 公网 https 部署时默认 true：会话 cookie 只走 HTTPS（生产不开会直接拒绝启动）。 */
    ADMIN_COOKIE_SECURE: bool(production),
    /** 兼容脚本/测试：允许 x-user-id 头直接指定用户。生产默认 false 且不允许开。 */
    ADMIN_ALLOW_HEADER_AUTH: bool(!production),
    /** 反向代理（nginx / caddy）后面取真实客户端 IP。生产默认 true。 */
    ADMIN_TRUST_PROXY: bool(production),
    /** 首次部署建管理员账号：仅当该邮箱不存在时创建（密码必须是强密码，部署时随机生成）。 */
    ADMIN_BOOTSTRAP_EMAIL: z.string().trim().optional(),
    ADMIN_BOOTSTRAP_USERNAME: z.string().trim().default("admin"),
    ADMIN_BOOTSTRAP_PASSWORD: z.string().optional(),
    /** 本地开发才 seed alice/bob（密码 webagent123）；生产默认 false。 */
    SEED_DEMO_USERS: bool(!production),
    /** 模型 baseUrl / discover 允许访问私网地址（本地 mock 用）；生产默认 false（SSRF 防护）。 */
    OUTBOUND_ALLOW_PRIVATE: bool(!production),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    /** 有 SMTP 就真发验证码邮件；没有时：开发模式把验证码回显（devCode），生产直接返回 503。 */
    SMTP_HOST: z.string().trim().optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
    SMTP_SECURE: bool(true),
    SMTP_USER: z.string().trim().optional(),
    SMTP_PASS: z.string().optional(),
    MAIL_FROM: z.string().trim().default("web-agent <no-reply@web-agent.local>"),
  });
}

export interface AdminEnv {
  production: boolean;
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
  trustProxy: boolean;
  seedDemoUsers: boolean;
  bootstrapAdmin: { email: string; username: string; password: string } | null;
  outboundAllowPrivate: boolean;
  logLevel: string;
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
  const production = raw.NODE_ENV === "production";
  const parsed = envSchema(production).parse(raw);

  if (production) {
    // ---- 公网红线：任何一个不满足就拒绝启动，避免"以为关了其实没关" ----
    if (parsed.ADMIN_ALLOW_HEADER_AUTH) {
      throw new Error("[admin] 生产环境不允许开启 ADMIN_ALLOW_HEADER_AUTH（x-user-id 头可冒充任意用户）");
    }
    if (!parsed.ADMIN_COOKIE_SECURE) {
      throw new Error("[admin] 生产环境必须设置 ADMIN_COOKIE_SECURE=true（否则会话 cookie 会走明文 HTTP）");
    }
    if (parsed.ENGINE_INTERNAL_TOKEN === DEV_INTERNAL_TOKEN) {
      throw new Error("[admin] 生产环境必须把 ENGINE_INTERNAL_TOKEN 换成随机值（不能用 dev 默认值）");
    }
  }

  const hasEmail = Boolean(parsed.ADMIN_BOOTSTRAP_EMAIL);
  const hasPassword = Boolean(parsed.ADMIN_BOOTSTRAP_PASSWORD);
  if (hasEmail !== hasPassword) {
    throw new Error("[admin] ADMIN_BOOTSTRAP_EMAIL 与 ADMIN_BOOTSTRAP_PASSWORD 必须同时设置");
  }

  return {
    production,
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
    trustProxy: parsed.ADMIN_TRUST_PROXY,
    seedDemoUsers: parsed.SEED_DEMO_USERS,
    bootstrapAdmin: hasEmail
      ? {
          email: parsed.ADMIN_BOOTSTRAP_EMAIL!.toLowerCase(),
          username: parsed.ADMIN_BOOTSTRAP_USERNAME.toLowerCase(),
          password: parsed.ADMIN_BOOTSTRAP_PASSWORD!,
        }
      : null,
    outboundAllowPrivate: parsed.OUTBOUND_ALLOW_PRIVATE,
    logLevel: parsed.LOG_LEVEL,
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
