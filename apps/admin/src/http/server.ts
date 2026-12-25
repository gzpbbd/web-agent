import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import Fastify from "fastify";
import {
  createConversationSchema,
  createDeviceSchema,
  createWorkspaceSchema,
  approvalDecisionSchema,
  enrollDeviceSchema,
  sendMessageSchema,
  updateWorkspaceSchema,
  updateConversationSchema,
  type ErrorBody,
  type HealthDto,
  type HttpLogsResponse,
  type UserDto,
} from "@web-agent/contracts";
import type { ChatService } from "../application/chat-service.ts";
import type { AdminEnv } from "../env.ts";
import { AppError, EngineApiError, EngineUnavailableError } from "../domain/errors.ts";
import type { EngineClient } from "../infrastructure/engine-client.ts";
import type { AdminStore } from "../infrastructure/admin-store.ts";
import { errorBody, parseInput } from "./validation.ts";

export interface AdminHttpDeps {
  env: AdminEnv;
  store: AdminStore;
  chats: ChatService;
  engine: EngineClient;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value ?? undefined;
}

async function currentUser(
  chats: ChatService,
  request: FastifyRequest,
): Promise<UserDto> {
  const userId = headerValue(request.headers["x-user-id"]) ?? "usr_alice";
  return chats.requireUser(userId);
}

/** Pipes an upstream SSE body to the browser with backpressure + abort. */
async function pipeSse(
  upstream: Response,
  reply: FastifyReply,
  signal: AbortSignal,
): Promise<void> {
  if (!upstream.body) {
    throw new AppError(502, "ENGINE_ERROR", "Harness 引擎没有返回事件流");
  }
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();

  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;
      if (!res.write(Buffer.from(value))) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            res.off("drain", finish);
            res.off("close", finish);
            resolve();
          };
          res.once("drain", finish);
          res.once("close", finish);
        });
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (!res.writableEnded) res.end();
}

/**
 * Public BFF for the Vue app.
 * Ownership is filtered by the x-user-id header (v1 has no real login yet).
 * Everything harness-related is fetched through the engine HTTP API and
 * streamed through unchanged.
 */
export async function buildAdminServer(deps: AdminHttpDeps): Promise<FastifyInstance> {
  const { env, store, chats, engine } = deps;
  const app = Fastify({ logger: { level: "warn" } });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send(errorBody(error.code, error.message));
    }
    if (error instanceof EngineUnavailableError) {
      return reply.code(503).send(errorBody("ENGINE_UNAVAILABLE", error.message));
    }
    if (error instanceof EngineApiError) {
      return reply
        .code(error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 502)
        .send(errorBody(error.code, error.message));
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
    request.log.error({ err: error }, "unhandled admin error");
    return reply.code(500).send(errorBody("INTERNAL_ERROR", "管理端内部错误"));
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send(errorBody("NOT_FOUND", "接口不存在")),
  );

  app.get("/api/health", async (_request, reply): Promise<HealthDto | FastifyReply> => {
    try {
      await store.ping();
    } catch {
      return reply.code(503).send(errorBody("DATABASE_UNAVAILABLE", "数据库不可用"));
    }
    return { status: "ok", engine: (await engine.health()) ? "up" : "down" };
  });

  app.get("/api/bootstrap", async (request) => {
    return chats.bootstrap(headerValue(request.headers["x-user-id"]));
  });

  app.get("/api/http-logs", async (request): Promise<HttpLogsResponse> => {
    const user = await currentUser(chats, request);
    const query = request.query as Record<string, string | string[] | undefined>;
    const runId = headerValue(query.runId);
    const rawLimit = Number(headerValue(query.limit) ?? 50);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(200, Math.max(1, Math.trunc(rawLimit)))
      : 50;
    const logs = await chats.listHttpLogs(user.id, {
      runId: runId && runId.length > 0 ? runId : undefined,
      limit,
    });
    return { logs };
  });

  app.post("/api/workspaces", async (request, reply) => {
    const user = await currentUser(chats, request);
    const input = parseInput(createWorkspaceSchema, request.body);
    const workspace = await chats.createWorkspace(user.id, input);
    return reply.code(201).send({ workspace });
  });

  app.patch("/api/workspaces/:workspaceId", async (request) => {
    const user = await currentUser(chats, request);
    const { workspaceId } = request.params as { workspaceId: string };
    const input = parseInput(updateWorkspaceSchema, request.body);
    return { workspace: await chats.renameWorkspace(user.id, workspaceId, input.name) };
  });

  /* ------------------------------ devices --------------------------- */

  app.get("/api/devices", async (request) => {
    const user = await currentUser(chats, request);
    return { devices: await chats.listDevices(user.id) };
  });

  app.post("/api/devices", async (request, reply) => {
    const user = await currentUser(chats, request);
    const input = parseInput(createDeviceSchema, { ...(request.body as object), userId: user.id });
    return reply.code(201).send(await chats.createDevice(user.id, input.name));
  });

  /** 重新签发 Runner 凭证：对话框关闭后仍能拿回启动命令。 */
  app.post("/api/devices/:deviceId/token", async (request) => {
    const user = await currentUser(chats, request);
    const { deviceId } = request.params as { deviceId: string };
    return chats.deviceToken(user.id, deviceId);
  });

  app.delete("/api/devices/:deviceId", async (request) => {
    const user = await currentUser(chats, request);
    const { deviceId } = request.params as { deviceId: string };
    return { device: await chats.revokeDevice(user.id, deviceId) };
  });

  /** 把某个工作区所在的设备挂到会话里，Agent 之后可以在该设备上执行工具。 */
  app.get("/api/conversations/:conversationId/devices", async (request) => {
    const user = await currentUser(chats, request);
    const { conversationId } = request.params as { conversationId: string };
    return { devices: await chats.listThreadDevices(user.id, conversationId) };
  });

  app.post("/api/conversations/:conversationId/devices", async (request, reply) => {
    const user = await currentUser(chats, request);
    const { conversationId } = request.params as { conversationId: string };
    const input = parseInput(enrollDeviceSchema, request.body);
    return reply.code(201).send(await chats.enrollDevice(user.id, conversationId, input.workspaceId));
  });

  app.post("/api/conversations", async (request, reply) => {
    const user = await currentUser(chats, request);
    const input = parseInput(createConversationSchema, request.body);
    const conversation = await chats.createConversation(user.id, input);
    return reply.code(201).send({ conversation });
  });

  app.patch("/api/conversations/:conversationId", async (request) => {
    const user = await currentUser(chats, request);
    const { conversationId } = request.params as { conversationId: string };
    const input = parseInput(updateConversationSchema, request.body);
    return {
      conversation: await chats.updateConversation(user.id, conversationId, input),
    };
  });

  app.get("/api/approvals", async (request) => {
    const user = await currentUser(chats, request);
    return { approvals: await chats.listPendingApprovals(user.id) };
  });

  app.post("/api/approvals/:approvalId/decision", async (request) => {
    const user = await currentUser(chats, request);
    const { approvalId } = request.params as { approvalId: string };
    const input = parseInput(approvalDecisionSchema, request.body);
    return {
      approval: await chats.decideApproval(
        user.id,
        approvalId,
        input.approved,
        input.reason,
      ),
    };
  });

  app.get("/api/conversations/:conversationId/messages", async (request) => {
    const user = await currentUser(chats, request);
    const { conversationId } = request.params as { conversationId: string };
    return chats.getMessages(user.id, conversationId);
  });

  app.post("/api/conversations/:conversationId/runs", async (request) => {
    const user = await currentUser(chats, request);
    const { conversationId } = request.params as { conversationId: string };
    const input = parseInput(sendMessageSchema, request.body);
    return chats.sendMessage(user.id, conversationId, input.content, input.modelId);
  });

  app.get(
    "/api/conversations/:conversationId/runs/:runId/events",
    async (request, reply) => {
      const { conversationId, runId } = request.params as {
        conversationId: string;
        runId: string;
      };
      // The browser uses EventSource here, which cannot set x-user-id. Prefer
      // the normal header (curl/tests) and fall back to the query param the
      // frontend appends to the events URL.
      const query = request.query as Record<string, string | string[] | undefined>;
      const userId =
        headerValue(request.headers["x-user-id"]) ??
        headerValue(query.userId) ??
        "usr_alice";
      const user = await chats.requireUser(userId);
      const lastEventId = headerValue(request.headers["last-event-id"]);
      const controller = new AbortController();
      const onClose = () => controller.abort();
      reply.raw.once("close", onClose);
      try {
        const upstream = await chats.streamRunEvents(
          user.id,
          conversationId,
          runId,
          lastEventId,
          controller.signal,
        );
        await pipeSse(upstream, reply, controller.signal);
      } catch (error) {
        if (reply.raw.headersSent) {
          if (!reply.raw.writableEnded) reply.raw.end();
        } else {
          throw error;
        }
      } finally {
        reply.raw.off("close", onClose);
        controller.abort();
      }
    },
  );

  app.post(
    "/api/conversations/:conversationId/runs/:runId/cancel",
    async (request) => {
      const user = await currentUser(chats, request);
      const { conversationId, runId } = request.params as {
        conversationId: string;
        runId: string;
      };
      return { run: await chats.cancelRun(user.id, conversationId, runId) };
    },
  );

  return app;
}
