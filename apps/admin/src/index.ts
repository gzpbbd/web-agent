import { createPool, migrate } from "@web-agent/database";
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
const pool = createPool(env.databaseUrl, {
  max: 10,
  applicationName: "web-agent-admin",
});
await migrate(pool, { logger: (line) => console.log(`[admin][db] ${line}`) });

const store = new AdminStore(pool);
const providers = loadModelCatalog({ log: (line) => console.log(line) });
await seedAccounts(store, providers);

const engine = new EngineClient(env.engineUrl, env.engineInternalToken);
const mail = createMailSender(env.smtp);
if (!mail.real) {
  console.log("[admin] SMTP 未配置：邮箱验证码走 dev 模式（接口会回显 devCode，并打印在日志里）");
}
const auth = new AuthService(store, mail, { sessionDays: env.sessionDays });
const chats = new ChatService(
  store,
  engine,
  buildDeviceSetup({
    repoRoot: ADMIN_REPO_ROOT,
    gatewayPort: env.gatewayPort,
    gatewayPublicUrl: env.gatewayPublicUrl,
  }),
);
const app = await buildAdminServer({ env, store, chats, engine, auth });

await app.listen({ host: env.host, port: env.port });
console.log(`[admin] listening on http://${env.host}:${env.port} · engine=${env.engineUrl}`);
console.log(
  `[admin] seeded 2 users (alice, bob) · ${providers.length} providers / ${providers.reduce(
    (total, provider) => total + provider.models.length,
    0,
  )} models`,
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
