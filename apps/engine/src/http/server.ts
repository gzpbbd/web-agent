import type { FastifyInstance } from "fastify";
import Fastify from "fastify";
import { z } from "zod";
import {
  TERMINAL_EVENT_TYPES,
  addAttachmentSchema,
  createRunSchema,
  createThreadSchema,
  createDeviceSchema,
  renameDeviceSchema,
  type DeviceDirectoryDto,
  forkConversationSchema,
  mountDeviceSchema,
  modelConfigSchema,
  permissionModeSchema,
  updateScheduleSchema,
  userIdQuerySchema,
  type RunDto,
  type ForkThreadDto,
} from "@web-agent/contracts";
import type { ThreadService } from "../application/thread-service.ts";
import type { TraceService } from "../application/trace-service.ts";
import type { ScheduleService } from "../application/schedule-service.ts";
import type { EngineEnv } from "../env.ts";
import type { EngineStore, RunRecord } from "../infrastructure/persistence/store.ts";
import {
  AttachmentNotAvailableError,
  ForkBoundaryError,
  ThreadBusyError,
} from "../infrastructure/persistence/store.ts";
import {
  DeviceNotAccessibleError,
  PrimaryDeviceError,
  ThreadNotFoundError,
} from "../application/thread-service.ts";
import { HttpError, errorBody, parseInput } from "./errors.ts";

export interface EngineHttpDeps {
  env: EngineEnv;
  store: EngineStore;
  threadService: ThreadService;
  trace: TraceService;
  schedules: ScheduleService;
}

const forkThreadSchema = forkConversationSchema.extend({
  newThreadId: z.string().uuid(),
});

const retryRunSchema = z.object({
  model: modelConfigSchema,
  permissionMode: permissionModeSchema.default("auto"),
});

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
    permissionMode: run.permissionMode,
  };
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
 * shared ENGINE_INTERNAL_TOKEN and is meant to be reached by the admin service,
 * never directly by a browser.
 */
export async function buildEngineServer(deps: EngineHttpDeps): Promise<FastifyInstance> {
  const { env, store, threadService, trace, schedules } = deps;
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

  /* ----------------------------- devices ---------------------------- */

  app.get("/v1/devices", async (request) => {
    const { userId } = parseInput(userIdQuerySchema, request.query);
    return { devices: await threadService.listDevices(userId) };
  });

  app.post("/v1/devices", async (request, reply) => {
    const parsed = parseInput(createDeviceSchema, request.body);
    return reply.code(201).send(await threadService.createDevice(parsed.userId, parsed.name, parsed.visibility ?? "private"));
  });

  app.post("/v1/devices/:deviceId/token", async (request) => {
    const { deviceId } = request.params as { deviceId: string };
    const { userId } = parseInput(userIdQuerySchema, request.query);
    const token = await threadService.issueDeviceToken(userId, deviceId);
    if (!token) throw new HttpError(404, "DEVICE_NOT_FOUND", "设备不存在或无权访问");
    return { token };
  });

  app.patch("/v1/devices/:deviceId", async (request) => {
    const { deviceId } = request.params as { deviceId: string };
    const { userId } = parseInput(userIdQuerySchema, request.query);
    const parsed = parseInput(renameDeviceSchema, request.body);
    const device = await threadService.renameDevice(userId, deviceId, parsed.name);
    if (!device) throw new HttpError(404, "DEVICE_NOT_FOUND", "设备不存在或无权访问");
    return { device };
  });

  app.get("/v1/devices/:deviceId/directories", async (request): Promise<DeviceDirectoryDto> => {
    const { deviceId } = request.params as { deviceId: string };
    const { userId } = parseInput(userIdQuerySchema, request.query);
    const query = request.query as Record<string, string | string[] | undefined>;
    const pathValue = typeof query.path === "string" ? query.path : undefined;
    const directory = await threadService.listDeviceDirectory(userId, deviceId, pathValue);
    if (!directory) {
      throw new HttpError(404, "DEVICE_DIRECTORY_UNAVAILABLE", "设备不存在、无权访问或该设备不支持目录浏览");
    }
    return directory;
  });

  app.delete("/v1/devices/:deviceId", async (request) => {
    const { deviceId } = request.params as { deviceId: string };
    const { userId } = parseInput(userIdQuerySchema, request.query);
    const device = await threadService.revokeDevice(userId, deviceId);
    if (!device) throw new HttpError(404, "DEVICE_NOT_FOUND", "设备不存在或无权访问");
    return { device };
  });

  app.post("/v1/threads/:threadId/devices", async (request, reply) => {
    const { threadId } = request.params as { threadId: string };
    const parsed = parseInput(mountDeviceSchema, request.body);
    try {
      const mounted = await threadService.mountDevice(threadId, parsed.userId, parsed.workspace);
      return reply.code(201).send(mounted);
    } catch (error) {
      if (error instanceof ThreadNotFoundError) {
        throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
      }
      if (error instanceof DeviceNotAccessibleError) {
        throw new HttpError(404, "DEVICE_NOT_FOUND", "设备不存在或无权访问");
      }
      if (errorCode(error) === "23505") {
        throw new HttpError(409, "DEVICE_ALREADY_MOUNTED", "该设备已挂载到此会话");
      }
      throw error;
    }
  });

  /* ----------------------------- threads ---------------------------- */

  app.post("/v1/threads", async (request, reply) => {
    const parsed = parseInput(createThreadSchema, request.body);
    const existing = await store.getThread(parsed.id);
    if (existing) throw new HttpError(409, "THREAD_EXISTS", "会话已存在");
    try {
      const thread = await threadService.createThread(parsed.id, parsed.workspace);
      return reply.code(201).send({ thread });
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

  app.get("/v1/threads/:threadId/devices", async (request) => {
    const { threadId } = request.params as { threadId: string };
    try {
      return { devices: await threadService.listThreadDevices(threadId) };
    } catch (error) {
      if (error instanceof ThreadNotFoundError) {
        throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
      }
      throw error;
    }
  });

  /** 解绑一个已挂载的非主工作区（主工作区是会话的默认目录，不能移除）。 */
  app.delete("/v1/threads/:threadId/devices/:deviceId", async (request) => {
    const { threadId, deviceId } = request.params as { threadId: string; deviceId: string };
    try {
      const removed = await threadService.removeDevice(threadId, deviceId);
      if (!removed) throw new HttpError(404, "DEVICE_NOT_MOUNTED", "该设备没有挂载到这个会话");
      return { removed: true };
    } catch (error) {
      if (error instanceof ThreadNotFoundError) {
        throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
      }
      if (error instanceof PrimaryDeviceError) {
        throw new HttpError(409, "PRIMARY_DEVICE_IMMUTABLE", error.message);
      }
      throw error;
    }
  });

  /** 批量取多个会话额外挂载的工作区（侧栏 +N 徽标用），只返回非主行。 */
  app.get("/v1/thread-devices", async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const threadIds = (query.threadIds ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
      .slice(0, 500);
    if (threadIds.length === 0) return { devices: [] };
    return { devices: await threadService.listExtraThreadDevices(threadIds) };
  });

  app.delete("/v1/threads/:threadId", async (request) => {
    const { threadId } = request.params as { threadId: string };
    const active = await store.findActiveRun(threadId);
    if (active) throw new HttpError(409, "THREAD_BUSY", "会话正在回复中，请先停止当前回复");
    const deleted = await store.deleteThread(threadId);
    if (!deleted) throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
    return { deleted: true };
  });

  /** Full execution trace of a conversation (runs, messages, events, LLM bodies, subagents). */
  app.get("/v1/threads/:threadId/trace", async (request) => {
    const { threadId } = request.params as { threadId: string };
    const query = request.query as Record<string, string | undefined>;
    const traceDto = await trace.build(threadId, query.runId);
    if (!traceDto) throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
    return traceDto;
  });

  app.post("/v1/threads/:threadId/fork", async (request, reply) => {
    const { threadId } = request.params as { threadId: string };
    const parsed = parseInput(forkThreadSchema, request.body);
    if (await store.getThread(parsed.newThreadId)) {
      throw new HttpError(409, "THREAD_EXISTS", "目标会话已存在");
    }
    try {
      const forked: ForkThreadDto = await threadService.forkThread(
        threadId,
        parsed.newThreadId,
        parsed.throughOrdinal ?? null,
      );
      return reply.code(201).send(forked);
    } catch (error) {
      if (error instanceof ThreadNotFoundError) {
        throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在或不能分叉");
      }
      if (error instanceof ThreadBusyError) {
        throw new HttpError(409, "THREAD_BUSY", "会话正在回复中，请等待完成后再分叉");
      }
      if (error instanceof ForkBoundaryError) {
        throw new HttpError(400, "FORK_BOUNDARY_INVALID", error.message);
      }
      throw error;
    }
  });

  app.get("/v1/threads/:threadId/attachments", async (request) => {
    const { threadId } = request.params as { threadId: string };
    if (!(await store.getThread(threadId))) {
      throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
    }
    return { attachments: await threadService.listAttachments(threadId) };
  });

  /** Registers an uploaded file; the admin service writes the bytes into the workspace. */
  app.post("/v1/threads/:threadId/attachments", async (request, reply) => {
    const { threadId } = request.params as { threadId: string };
    const parsed = parseInput(addAttachmentSchema, request.body);
    try {
      const attachment = await threadService.addAttachment(threadId, parsed);
      return reply.code(201).send({ attachment });
    } catch (error) {
      if (error instanceof ThreadNotFoundError) {
        throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
      }
      throw error;
    }
  });

  app.delete("/v1/threads/:threadId/attachments/:attachmentId", async (request, reply) => {
    const { threadId, attachmentId } = request.params as { threadId: string; attachmentId: string };
    const deleted = await store.deleteUnconsumedAttachment(threadId, attachmentId);
    if (!deleted) throw new HttpError(409, "ATTACHMENT_IN_USE", "附件已被某次运行使用或不存在，无法移除");
    return reply.code(204).send();
  });

  /* --------------------------- schedules ---------------------------- */

  app.get("/v1/threads/:threadId/schedules", async (request) => {
    const { threadId } = request.params as { threadId: string };
    if (!(await store.getThread(threadId))) throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
    return { schedules: await schedules.list(threadId) };
  });

  app.get("/v1/schedules/:scheduleId", async (request) => {
    const { scheduleId } = request.params as { scheduleId: string };
    const schedule = await schedules.get(scheduleId);
    if (!schedule) throw new HttpError(404, "SCHEDULE_NOT_FOUND", "定时任务不存在");
    return { schedule };
  });

  app.patch("/v1/schedules/:scheduleId", async (request) => {
    const { scheduleId } = request.params as { scheduleId: string };
    const parsed = parseInput(updateScheduleSchema, request.body);
    try {
      const schedule = await schedules.update(scheduleId, parsed);
      if (!schedule) throw new HttpError(404, "SCHEDULE_NOT_FOUND", "定时任务不存在");
      return { schedule };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, "SCHEDULE_INVALID", error instanceof Error ? error.message : "定时任务参数不合法");
    }
  });

  app.delete("/v1/schedules/:scheduleId", async (request) => {
    const { scheduleId } = request.params as { scheduleId: string };
    const threadId = await schedules.remove(scheduleId);
    if (!threadId) throw new HttpError(404, "SCHEDULE_NOT_FOUND", "定时任务不存在");
    return { deleted: true, threadId };
  });

  app.post("/v1/threads/:threadId/runs", async (request, reply) => {
    const { threadId } = request.params as { threadId: string };
    const parsed = parseInput(createRunSchema, request.body);
    try {
      const run = await threadService.createRun(
        threadId,
        parsed.content,
        parsed.model,
        parsed.permissionMode,
        parsed.attachmentIds ?? [],
      );
      return reply.code(202).send({ run: asRunDto(run) });
    } catch (error) {
      if (error instanceof ThreadBusyError) {
        throw new HttpError(409, "THREAD_BUSY", "当前会话正在回复中，请等待完成或先停止");
      }
      if (error instanceof ThreadNotFoundError) {
        throw new HttpError(404, "THREAD_NOT_FOUND", "会话不存在");
      }
      if (error instanceof AttachmentNotAvailableError) {
        throw new HttpError(400, "ATTACHMENT_NOT_AVAILABLE", error.message);
      }
      throw error;
    }
  });

  /** 重新生成最后一轮：删掉上一轮回答（保留用户消息）并用给定模型重跑。 */
  app.post("/v1/threads/:threadId/retry", async (request, reply) => {
    const { threadId } = request.params as { threadId: string };
    const parsed = parseInput(retryRunSchema, request.body);
    try {
      const run = await threadService.retryRun(threadId, parsed.model, parsed.permissionMode);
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

  return app;
}
