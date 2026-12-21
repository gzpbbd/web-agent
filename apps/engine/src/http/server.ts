import type { FastifyInstance } from "fastify";
import Fastify from "fastify";
import {
  TERMINAL_EVENT_TYPES,
  createRunSchema,
  createThreadSchema,
  heartbeatSchema,
  registerDeviceSchema,
  type EngineInfo,
  type RunDto,
} from "@web-agent/contracts";
import type { ThreadService } from "../application/thread-service.ts";
import type { EngineEnv } from "../env.ts";
import type { ModelProvider } from "../domain/model.ts";
import type {
  EngineStore,
  RunRecord,
  ThreadRecord,
} from "../infrastructure/persistence/store.ts";
import { ThreadBusyError, ThreadNotFoundError } from "../infrastructure/persistence/store.ts";
import { HttpError, errorBody, parseInput } from "./errors.ts";

export interface EngineHttpDeps {
  env: EngineEnv;
  store: EngineStore;
  threadService: ThreadService;
  provider: ModelProvider;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asRunDto(run: RunRecord): RunDto {
  return {
    id: run.id,
    threadId: run.threadId,
    status: run.status,
    error: run.error,
    usage: run.usage,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  };
}

function asThreadDto(thread: ThreadRecord): Record<string, unknown> {
  return { ...thread };
}

function isTerminal(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return String((error as { code?: unknown }).code);
  }
  return undefined;
}

/**
 * Engine HTTP surface. It is an internal API: every /v1 route requires the
 * shared ENGINE_INTERNAL_TOKEN and is meant to be reached by the admin service
 * (and device clients in later milestones), never directly by a browser.
 */
export async function buildEngineServer(deps: EngineHttpDeps): Promise<FastifyInstance> {
  const { env, store, threadService, provider } = deps;
  const app = Fastify({ logger: { level: "warn" } });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send(errorBody(error.code, error.message));
    }
    const statusCode =
      typeof error === "object" && error !== null && "statusCode" in error
        ? Number((error as { statusCode?: number }).statusCode)
        : 500;
    if (statusCode >= 400 && statusCode < 500) {
      return reply
        .code(statusCode)
        .send(errorBody("BAD_REQUEST", error instanceof Error ? error.message : "请求不合法"));
    }
    request.log.error({ err: error }, "unhandled engine error");
    return reply.code(500).send(errorBody("INTERNAL_ERROR", "引擎内部错误"));
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send(errorBody("NOT_FOUND", "接口不存在")),
  );

  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0];
    if (path === "/health") return;
    const token = request.headers["x-engine-token"];
    if (token !== env.internalToken) {
      return reply.code(401).send(errorBody("UNAUTHORIZED", "缺少或错误的引擎内部凭证"));
    }
  });

  app.get("/health", async (_request, reply) => {
    try {
      await store.ping();
      return { status: "ok", service: "harness-engine" };
    } catch {
      return reply.code(503).send({ status: "degraded", service: "harness-engine" });
    }
  });

  app.get("/v1/meta", async (): Promise<EngineInfo> => ({
    provider: provider.key,
    model: provider.model,
    label: provider.label,
    demoMode: provider.demoMode,
    maxSteps: env.agentMaxSteps,
    features: ["simple-react-loop", "streaming", "tool:get_current_time", "postgres-persistence"],
  }));

  /* ----------------------------- threads ---------------------------- */

  app.post("/v1/threads", async (request, reply) => {
    const parsed = parseInput(createThreadSchema, request.body);
    const existing = await store.getThread(parsed.id);
    if (existing) throw new HttpError(409, "THREAD_EXISTS", "会话已存在");
    try {
      const thread = await threadService.createThread(parsed.id, parsed.agent);
      return reply.code(201).send({ thread: asThreadDto(thread) });
    } catch (error) {
      if (errorCode(error) === "23505") {
        throw new HttpError(409, "THREAD_EXISTS", "会话已存在");
      }
      throw error;
    }
  });

  app.get("/v1/threads/:threadId/messages", async (request) => {
    const { threadId } = request.params as { threadId: string };
    const result = await threadService.threadMessages(threadId);
    if (!result) throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
    return result;
  });

  app.delete("/v1/threads/:threadId", async (request) => {
    const { threadId } = request.params as { threadId: string };
    const active = await store.findActiveRun(threadId);
    if (active) throw new HttpError(409, "THREAD_BUSY", "会话正在回复中，请先停止当前回复");
    const deleted = await store.deleteThread(threadId);
    if (!deleted) throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
    return { deleted: true };
  });

  app.post("/v1/threads/:threadId/runs", async (request, reply) => {
    const { threadId } = request.params as { threadId: string };
    const parsed = parseInput(createRunSchema, request.body);
    try {
      const run = await threadService.createRun(threadId, parsed.content);
      return reply.code(202).send({ run: asRunDto(run) });
    } catch (error) {
      if (error instanceof ThreadBusyError) {
        throw new HttpError(409, "THREAD_BUSY", "当前会话正在回复中，请等待完成或先停止");
      }
      if (error instanceof ThreadNotFoundError) {
        throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
      }
      throw error;
    }
  });

  /* ------------------------------- runs ----------------------------- */

  app.get("/v1/runs/:runId", async (request) => {
    const { runId } = request.params as { runId: string };
    const run = await store.getRun(runId);
    if (!run) throw new HttpError(404, "RUN_NOT_FOUND", "运行不存在");
    return { run: asRunDto(run) };
  });

  app.post("/v1/runs/:runId/cancel", async (request) => {
    const { runId } = request.params as { runId: string };
    const run = await threadService.cancelRun(runId);
    if (!run) throw new HttpError(404, "RUN_NOT_FOUND", "运行不存在");
    return { run: asRunDto(run) };
  });

  app.get("/v1/runs/:runId/events", async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const run = await store.getRun(runId);
    if (!run) throw new HttpError(404, "RUN_NOT_FOUND", "运行不存在");

    const query = request.query as Record<string, string | undefined>;
    const headerCursor = request.headers["last-event-id"];
    let cursor = Number(
      (Array.isArray(headerCursor) ? headerCursor[0] : headerCursor) ?? query.after ?? 0,
    );
    if (!Number.isSafeInteger(cursor) || cursor < 0) cursor = 0;

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();

    let closed = false;
    const markClosed = () => {
      closed = true;
    };
    // ServerResponse "close" fires when the client goes away (unlike
    // IncomingMessage "close", which can fire as soon as the request is read).
    res.on("close", markClosed);
    res.on("error", markClosed);

    let lastWrite = Date.now();
    let terminalSince: number | null = null;

    try {
      while (!closed) {
        const events = await store.listEventsAfter(runId, cursor, 200);
        if (events.length > 0) {
          for (const item of events) {
            if (closed) break;
            // Deliberately no `event:` field: the browser receives every frame
            // through EventSource.onmessage and reads `type` from the JSON.
            // The SSE id is the numeric engine_events.id, so Last-Event-ID
            // replay works after a reconnect.
            res.write(`id: ${item.id}\ndata: ${JSON.stringify(item.event)}\n\n`);
            cursor = item.id;
            lastWrite = Date.now();
            terminalSince = null;
            if (TERMINAL_EVENT_TYPES.includes(item.event.type)) return;
          }
          continue;
        }

        const current = await store.getRun(runId);
        if (!current) break;
        if (isTerminal(current.status)) {
          // Terminal status and its event are committed atomically. The short
          // grace period covers an SSE reader that lands between two queries.
          terminalSince ??= Date.now();
          if (Date.now() - terminalSince > 5000) break;
        } else {
          terminalSince = null;
        }

        if (Date.now() - lastWrite >= 15_000) {
          res.write(": heartbeat\n\n");
          lastWrite = Date.now();
        }
        await sleep(120);
      }
    } catch (error) {
      if (!closed) console.error("[engine] SSE pump failed:", error);
    } finally {
      res.off("close", markClosed);
      res.off("error", markClosed);
      if (!res.writableEnded) res.end();
    }
  });

  /* ----------------------------- devices ---------------------------- */

  app.post("/v1/devices/register", async (request, reply) => {
    const parsed = parseInput(registerDeviceSchema, request.body);
    const device = await store.registerDevice(parsed);
    return reply.code(201).send({ device });
  });

  app.post("/v1/devices/:deviceId/heartbeat", async (request) => {
    const { deviceId } = request.params as { deviceId: string };
    const parsed = parseInput(heartbeatSchema, request.body);
    const device = await store.heartbeatDevice(deviceId, parsed.status);
    if (!device) throw new HttpError(404, "DEVICE_NOT_FOUND", "设备不存在，请重新注册");
    return { device };
  });

  app.get("/v1/devices", async () => ({ devices: await store.listDevices() }));

  return app;
}
