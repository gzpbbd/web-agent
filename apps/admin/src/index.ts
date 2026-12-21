import { createPool, migrate } from "@web-agent/database";
import { loadAdminEnv } from "./env.ts";
import { AuthService } from "./application/auth-service.ts";
import { ConversationService } from "./application/conversation-service.ts";
import { EngineClient } from "./infrastructure/engine-client.ts";
import { AdminStore } from "./infrastructure/admin-store.ts";
import { buildAdminServer } from "./http/server.ts";

const env = loadAdminEnv();
const pool = createPool(env.databaseUrl, {
  max: 10,
  applicationName: "web-agent-admin",
});
await migrate(pool, { logger: (line) => console.log(`[admin][db] ${line}`) });

const store = new AdminStore(pool);
const engine = new EngineClient(env.engineUrl, env.engineInternalToken);
const auth = new AuthService(store);
const conversations = new ConversationService(store, engine, env.workspaceName);
const app = await buildAdminServer({
  env,
  store,
  auth,
  conversations,
  engine,
});

await app.listen({ host: env.host, port: env.port });
console.log(`[admin] listening on http://${env.host}:${env.port} · engine=${env.engineUrl}`);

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
