import { createPool, migrate } from "@web-agent/database";
import { loadEngineEnv } from "./env.ts";
import { RunWorker } from "./application/run-worker.ts";
import { ThreadService } from "./application/thread-service.ts";
import { ToolRegistry } from "./domain/tools.ts";
import { createModelProvider } from "./infrastructure/models/index.ts";
import { EngineStore } from "./infrastructure/persistence/store.ts";
import { buildBuiltinTools } from "./infrastructure/tools/builtin.ts";
import { buildEngineServer } from "./http/server.ts";

const env = loadEngineEnv();
const pool = createPool(env.databaseUrl, {
  max: 10 + env.workerConcurrency,
  applicationName: "web-agent-engine",
});

await migrate(pool, { logger: (line) => console.log(`[engine][db] ${line}`) });

const tools = new ToolRegistry(buildBuiltinTools());
const store = new EngineStore(pool);
const worker = new RunWorker({
  store,
  tools,
  providerFactory: (config) => createModelProvider(config, env.modelTimeoutMs),
  maxSteps: env.agentMaxSteps,
  pollMs: env.workerPollMs,
  concurrency: env.workerConcurrency,
});
const threadService = new ThreadService(store, worker);
const app = await buildEngineServer({ env, store, threadService });

worker.start();
await app.listen({ host: env.host, port: env.port });
console.log(
  `[engine] listening on http://${env.host}:${env.port} · tools=${tools
    .list()
    .map((tool) => tool.name)
    .join(", ")} · maxSteps=${env.agentMaxSteps}`,
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[engine] ${signal} received, shutting down...`);
  await worker.stop().catch(() => undefined);
  await app.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
