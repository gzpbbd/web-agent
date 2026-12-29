import { randomUUID } from "node:crypto";
import { createPool, migrate } from "@web-agent/database";
import { loadEngineEnv } from "./env.ts";
import { RunWorker } from "./application/run-worker.ts";
import { CompactionService } from "./application/compaction-service.ts";
import { McpManager } from "./application/mcp-manager.ts";
import { ScheduleRunner } from "./application/schedule-runner.ts";
import { ScheduleService } from "./application/schedule-service.ts";
import { SubagentService } from "./application/subagent-service.ts";
import { ThreadService } from "./application/thread-service.ts";
import { TraceService } from "./application/trace-service.ts";
import { ToolRegistry } from "./domain/tools.ts";
import { createModelProvider } from "./infrastructure/models/index.ts";
import { EngineStore } from "./infrastructure/persistence/store.ts";
import { buildBuiltinTools } from "./infrastructure/tools/builtin.ts";
import { buildAskUserTool } from "./infrastructure/tools/ask-user.ts";
import { buildMemoryTools } from "./infrastructure/tools/memory.ts";
import { buildSkillTool } from "./infrastructure/tools/skill.ts";
import { buildScheduleTools } from "./infrastructure/tools/schedule.ts";
import { buildSubagentTools, type SubagentPort } from "./infrastructure/tools/subagent.ts";
import { buildToolOutputTools } from "./infrastructure/tools/tool-outputs.ts";
import { buildTodoTools } from "./infrastructure/tools/todo.ts";
import { HttpLogRecorder } from "./infrastructure/logging/http-log.ts";
import { createRedisPair, closeRedisPair } from "./infrastructure/redis.ts";
import { RedisDeviceClient } from "./infrastructure/devices/redis-device-client.ts";
import { buildEngineServer } from "./http/server.ts";

const env = loadEngineEnv();
const pool = createPool(env.databaseUrl, {
  max: 10 + env.workerConcurrency,
  applicationName: "web-agent-engine",
});

await migrate(pool, { logger: (line) => console.log(`[engine][db] ${line}`) });

const store = new EngineStore(pool);
const redis = createRedisPair(env.redisUrl, "web-agent-engine");
const deviceClient = new RedisDeviceClient(
  redis,
  `eng_${randomUUID().slice(0, 8)}`,
  env.remoteToolTimeoutMs,
);
deviceClient.start();
const httpLog = new HttpLogRecorder({
  pool,
  enabled: env.httpLogEnabled,
  maxBodyChars: env.httpLogMaxBodyChars,
});
// The worker needs the tool registry and the subagent service needs the
// worker; the port is late-bound so both can be constructed in one pass.
let subagentService: SubagentService | null = null;
const subagentPort: SubagentPort = {
  spawn: (input) => requireSubagents().spawn(input),
  wait: (agentId, timeoutMs, signal) => requireSubagents().wait(agentId, timeoutMs, signal),
  sendInput: (agentId, message) => requireSubagents().sendInput(agentId, message),
  close: (agentId) => requireSubagents().close(agentId),
};
function requireSubagents(): SubagentService {
  if (!subagentService) throw new Error("subagent service not initialised");
  return subagentService;
}
const scheduleService = new ScheduleService(store);
const tools = new ToolRegistry([
  ...buildBuiltinTools(),
  ...buildMemoryTools(store),
  ...buildToolOutputTools(store),
  ...buildTodoTools(store),
  ...buildSubagentTools(subagentPort),
  buildAskUserTool(store, { timeoutMs: env.approvalTimeoutMs }),
  buildSkillTool(),
  ...buildScheduleTools(store, scheduleService),
]);
const compaction = new CompactionService({
  store,
  thresholdRatio: env.compactThresholdRatio,
  reserveTokens: env.compactReserveTokens,
  retainMessages: env.compactRetainMessages,
  triggerTokens: env.compactTriggerTokens,
  maxFailures: env.compactMaxFailures,
});
// v9：公网部署默认关掉 MCP（stdio 会在引擎主机上 spawn 进程，属于多租户风险面）。
const mcpManager = env.mcpEnabled ? new McpManager({ clientName: "web-agent", clientVersion: "0.6.0" }) : null;
if (!env.mcpEnabled) console.log("[engine] MCP_ENABLED=false：MCP 已禁用");
const worker = new RunWorker({
  store,
  tools,
  deviceClient,
  ...(mcpManager ? { mcp: mcpManager } : {}),
  providerFactory: (config, context) =>
    createModelProvider(config, env.modelTimeoutMs, { ...context, httpLog }),
  maxSteps: env.agentMaxSteps,
  pollMs: env.workerPollMs,
  concurrency: env.workerConcurrency,
  compaction,
  memory: {
    promptLimit: env.memoryPromptLimit,
    promptMaxChars: env.memoryPromptMaxChars,
  },
  retry: {
    maxAttempts: env.modelMaxAttempts,
    baseDelayMs: env.modelRetryBaseMs,
    maxDelayMs: env.modelRetryMaxMs,
    jitterRatio: env.modelRetryJitter,
  },
  toolOutputSpillChars: env.toolOutputSpillChars,
  approvalTimeoutMs: env.approvalTimeoutMs,
  leaseSeconds: env.runLeaseSeconds,
  heartbeatMs: env.runHeartbeatMs,
  reapIntervalMs: env.runReapIntervalMs,
  onRunSettled: async (run) => {
    await subagentService?.onParentRunSettled(run.threadId);
  },
});
subagentService = new SubagentService({
  store,
  worker,
  leaseSeconds: env.runLeaseSeconds,
});
const scheduleRunner = new ScheduleRunner({ store, worker, intervalMs: env.schedulerTickMs });
scheduleRunner.start();
const threadService = new ThreadService(store, worker, {
  client: deviceClient,
  tokenSecret: env.deviceTokenSecret,
  localDeviceEnabled: env.localDeviceEnabled,
});
const trace = new TraceService(store, tools.specs());
const app = await buildEngineServer({ env, store, threadService, trace, schedules: scheduleService });

worker.start();
await app.listen({ host: env.host, port: env.port });

// 清理与开关无关：关闭日志后历史数据仍按保留天数删除；RETENTION_DAYS=0 表示不清理。
if (env.httpLogRetentionDays > 0) {
  const prune = () =>
    httpLog
      .prune(env.httpLogRetentionDays)
      .then((removed) => {
        if (removed > 0) console.log(`[engine] http log prune removed ${removed} rows`);
      })
      .catch((error) => {
        console.error("[engine] http log prune failed:", error);
      });
  void prune();
  const pruneTimer = setInterval(() => void prune(), 6 * 60 * 60 * 1000);
  pruneTimer.unref?.();
}

console.log(
  `[engine] listening on http://${env.host}:${env.port} · tools=${tools
    .list()
    .map((tool) => tool.name)
    .join(", ")} · maxSteps=${env.agentMaxSteps > 0 ? env.agentMaxSteps : "unlimited"} · httpLog=${env.httpLogEnabled ? "on" : "off"}`,
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[engine] ${signal} received, shutting down...`);
  await worker.stop().catch(() => undefined);
  scheduleRunner.stop();
  await mcpManager?.close().catch(() => undefined);
  await httpLog.close().catch(() => undefined);
  await deviceClient.stop().catch(() => undefined);
  await closeRedisPair(redis).catch(() => undefined);
  await app.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
