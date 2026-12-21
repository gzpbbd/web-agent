import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import Fastify from "fastify";
import {
  createConversationSchema,
  sendMessageSchema,
  updateConversationSchema,
  type ConversationDto,
  type ErrorBody,
  type HealthDto,
} from "@web-agent/contracts";
import type { AuthService } from "../application/auth-service.ts";
import type { ConversationService } from "../application/conversation-service.ts";
import type { AdminEnv } from "../env.ts";
import {
  AppError,
  EngineApiError,
  EngineUnavailableError,
} from "../domain/errors.ts";
import type { EngineClient } from "../infrastructure/engine-client.ts";
import type { AdminStore } from "../infrastructure/admin-store.ts";
import { requireUser } from "./auth.ts";
import { errorBody, parseInput } from "./validation.ts";

export interface AdminHttpDeps {
  env: AdminEnv;
  store: AdminStore;
  auth: AuthService;
  conversations: ConversationService;
  engine: EngineClient;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value ?? undefined;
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
 *
 * Identity, agents and the user's conversation index come from admin_* tables.
 * Everything harness-related (messages, runs, events) is fetched through the
 * engine's HTTP interface and streamed through unchanged.
 */
export async function buildAdminServer(deps: AdminHttpDeps): Promise<FastifyInstance> {
  const { env, store, auth, conversations, engine } = deps;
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

  app.get("/api/bootstrap", async (request, reply) => {
    const user = await requireUser(auth, request, reply);
    return conversations.bootstrap(user);
  });

  app.get("/api/conversations", async (request, reply) => {
    const user = await requireUser(auth, request, reply);
    return { items: await conversations.listConversations(user.id) };
  });

  app.post("/api/conversations", async (request, reply) => {
    const user = await requireUser(auth, request, reply);
    const input = parseInput(createConversationSchema, request.body);
    const conversation = await conversations.createConversation(user.id, input.agentId);
    return reply.code(201).send({ conversation } satisfies { conversation: ConversationDto });
  });

  app.get("/api/conversations/:conversationId/messages", async (request, reply) => {
    const user = await requireUser(auth, request, reply);
    const { conversationId } = request.params as { conversationId: string };
    return conversations.getMessages(user.id, conversationId);
  });

  app.post("/api/conversations/:conversationId/runs", async (request, reply) => {
    const user = await requireUser(auth, request, reply);
    const { conversationId } = request.params as { conversationId: string };
    const input = parseInput(sendMessageSchema, request.body);
    return conversations.sendMessage(user.id, conversationId, input.content);
  });

  app.get(
    "/api/conversations/:conversationId/runs/:runId/events",
    async (request, reply) => {
      const user = await requireUser(auth, request, reply);
      const { conversationId, runId } = request.params as {
        conversationId: string;
        runId: string;
      };
      const lastEventId = headerValue(request.headers["last-event-id"]);
      const controller = new AbortController();
      const onClose = () => controller.abort();
      reply.raw.once("close", onClose);
      try {
        const upstream = await conversations.streamRunEvents(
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
    async (request, reply) => {
      const user = await requireUser(auth, request, reply);
      const { conversationId, runId } = request.params as {
        conversationId: string;
        runId: string;
      };
      return { run: await conversations.cancelRun(user.id, conversationId, runId) };
    },
  );

  app.patch("/api/conversations/:conversationId", async (request, reply) => {
    const user = await requireUser(auth, request, reply);
    const { conversationId } = request.params as { conversationId: string };
    const input = parseInput(updateConversationSchema, request.body);
    return {
      conversation: await conversations.renameConversation(
        user.id,
        conversationId,
        input.title,
      ),
    };
  });

  app.delete("/api/conversations/:conversationId", async (request, reply) => {
    const user = await requireUser(auth, request, reply);
    const { conversationId } = request.params as { conversationId: string };
    await conversations.deleteConversation(user.id, conversationId);
    return { deleted: true };
  });

  // Keep the service name discoverable for debugging without leaking config.
  app.get("/api/meta", async () => ({ workspace: { name: env.workspaceName } }));

  return app;
}
