import { randomUUID } from "node:crypto";
import { createPool, migrate } from "@web-agent/database";
import { hashPassword } from "./domain/password.ts";
import { ADMIN_REPO_ROOT, loadAdminEnv } from "./env.ts";
import { ChatService } from "./application/chat-service.ts";
import { AuthService } from "./application/auth-service.ts";
import { buildDeviceSetup } from "./application/device-setup.ts";
import { seedAccounts } from "./application/seed-service.ts";
import { EngineClient } from "./infrastructure/engine-client.ts";
import { AdminStore } from "./infrastructure/admin-store.ts";
import { loadModelCatalog } from "./infrastructure/model-catalog.ts";
import { createMailSender } from "./infrastructure/mail.ts";
import { buildAdminServer } from "./http/server.ts";

const env = loadAdminEnv();
if (env.production) {
  console.log("[admin] production mode: header auth disabled, secure cookies enforced, outbound SSRF guard on");
}
const pool = createPool(env.databaseUrl, {
  max: 10,
  applicationName: "web-agent-admin",
});
await migrate(pool, { logger: (line) => console.log(`[admin][db] ${line}`) });

const store = new AdminStore(pool);
// 只有要 seed 演示账号时才需要厂商 key（config/providers.json）；生产不 seed 时不需要。
const providers = env.seedDemoUsers ? loadModelCatalog({ log: (line) => console.log(line) }) : [];
if (env.seedDemoUsers) {
  await seedAccounts(store, providers);
} else {
  console.log("[admin] SEED_DEMO_USERS=false：跳过演示账号（alice / bob）");
}
if (env.bootstrapAdmin) {
  const existing = await store.findUserByEmail(env.bootstrapAdmin.email);
  if (!existing) {
    const created = await store.createUser({
      id: `usr_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
      username: env.bootstrapAdmin.username,
      displayName: env.bootstrapAdmin.username,
      email: env.bootstrapAdmin.email,
      passwordHash: hashPassword(env.bootstrapAdmin.password),
      role: "admin",
    });
    console.log(created ? `[admin] 已创建管理员账号 ${env.bootstrapAdmin.username}` : "[admin] 管理员账号创建失败（用户名/邮箱冲突）");
  } else if (existing.role !== "admin") {
    await store.setUserRole(existing.id, "admin");
    console.log(`[admin] 已将 ${existing.username} 设为管理员`);
  }
}

const engine = new EngineClient(env.engineUrl, env.engineInternalToken);
const mail = createMailSender(env.smtp);
const emailDevMode = !env.production;
if (!mail.real) {
  console.log(
    emailDevMode
      ? "[admin] SMTP 未配置：邮箱验证码走 dev 模式（接口会回显 devCode，并打印在日志里）"
      : "[admin] SMTP 未配置：注册 / 找回密码的发验证码接口会返回 503（配置 SMTP_HOST 后重启即可）",
  );
}
const auth = new AuthService(store, mail, { sessionDays: env.sessionDays, emailDevMode });
const chats = new ChatService(
  store,
  engine,
  buildDeviceSetup({
    repoRoot: ADMIN_REPO_ROOT,
    gatewayPort: env.gatewayPort,
    gatewayPublicUrl: env.gatewayPublicUrl,
  }),
  { outboundAllowPrivate: env.outboundAllowPrivate },
);
const app = await buildAdminServer({ env, store, chats, engine, auth });

await app.listen({ host: env.host, port: env.port });
console.log(`[admin] listening on http://${env.host}:${env.port} · engine=${env.engineUrl}`);
console.log(
  `[admin] ${env.seedDemoUsers ? "seeded 2 users (alice, bob)" : "demo users skipped"} · ${providers.length} providers / ${providers.reduce(
    (total, provider) => total + provider.models.length,
    0,
  )} models · headerAuth=${env.allowHeaderAuth} cookieSecure=${env.cookieSecure} trustProxy=${env.trustProxy}`,
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[admin] ${signal} received, shutting down...`);
  await app.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
