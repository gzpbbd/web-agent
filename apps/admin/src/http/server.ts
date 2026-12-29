import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import {
  changePasswordSchema,
  createConversationSchema,
  createDeviceSchema,
  createModelSchema,
  createWorkspaceSchema,
  discoverModelsSchema,
  renameDeviceSchema,
  forkConversationSchema,
  approvalDecisionSchema,
  enrollDeviceSchema,
  loginRequestSchema,
  registerRequestSchema,
  requestEmailCodeSchema,
  resetPasswordSchema,
  sendMessageSchema,
  updateModelSchema,
  updateScheduleSchema,
  updateWorkspaceSchema,
  updateConversationSchema,
  userQuestionReplySchema,
  type ErrorBody,
  type HealthDto,
  type HttpLogsResponse,
  type ConversationTraceDto,
  type AttachmentDto,
  type UserDto,
} from "@web-agent/contracts";
import type { ChatService } from "../application/chat-service.ts";
import { sanitizeFilename } from "../application/chat-service.ts";
import type { AuthService } from "../application/auth-service.ts";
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
  auth: AuthService;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value ?? undefined;
}

export const SESSION_COOKIE = "wa_session";

/** Reads one cookie value from the raw Cookie header. */
export function cookieValue(request: FastifyRequest, name: string): string | null {
  const raw = headerValue(request.headers.cookie);
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return part.slice(index + 1).trim();
      }
    }
  }
  return null;
}

function sessionCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${
    secure ? "; Secure" : ""
  }`;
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
  const { env, store, chats, engine, auth } = deps;
  const app = Fastify({ logger: { level: env.logLevel }, trustProxy: env.trustProxy });

  // v9 安全响应头（API 响应；HTML 页面的 CSP / HSTS 由反向代理负责）
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
    reply.header("x-frame-options", "DENY");
    reply.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
    reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    return payload;
  });

  // v9 全局限流：每 IP 每分钟 600 次（SSE 事件流 / 健康检查不计；登录 / 发码另有更严的阈值）
  app.addHook("onRequest", async (request, reply) => {
    const url = request.url;
    if (url.startsWith("/api/health")) return;
    if (url.includes("/events")) return;
    const gate = await chats.hitRateLimit(`api:ip:${request.ip}`, 600, 60);
    if (!gate.allowed) {
      reply.header("retry-after", String(gate.retryAfterSeconds));
      await chats.recordSecurityEvent(request.ip, "ratelimit.blocked", { scope: "api", path: url.split("?")[0] });
      throw new AppError(429, "RATE_LIMITED", "请求过于频繁，请稍后再试");
    }
  });

  /**
   * 登录态：优先读 HttpOnly 会话 cookie；ADMIN_ALLOW_HEADER_AUTH 打开时兼容
   * x-user-id 头（脚本 / 自动化测试用；公网部署建议在 .env 里关掉）。
   */
  const currentUser = async (request: FastifyRequest): Promise<UserDto> => {
    const viaSession = await auth.sessionUser(cookieValue(request, SESSION_COOKIE));
    if (viaSession) return viaSession;
    if (env.allowHeaderAuth) {
      const userId = headerValue(request.headers["x-user-id"]);
      if (userId) return chats.requireUser(userId);
    }
    throw new AppError(401, "UNAUTHENTICATED", "请先登录");
  };

  const setSession = (reply: FastifyReply, grant: { token: string; expiresAt: Date }): void => {
    const maxAge = Math.max(0, Math.floor((grant.expiresAt.getTime() - Date.now()) / 1000));
    reply.header("set-cookie", sessionCookie(grant.token, maxAge, env.cookieSecure));
  };
  await app.register(multipart, {
    limits: { fileSize: 20 * 1024 * 1024, files: 10, fields: 2 },
  });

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

  /* ------------------------------ auth v6 ---------------------------- */

  app.get("/api/security-events", async (request) => {
    const user = await currentUser(request);
    if (user.role !== "admin") throw new AppError(403, "ADMIN_REQUIRED", "需要管理员权限");
    const query = request.query as Record<string, string | string[] | undefined>;
    const limit = Number(headerValue(query.limit) ?? 100);
    return { events: await chats.listSecurityEvents(Number.isFinite(limit) ? limit : 100) };
  });

  app.post("/api/auth/register/code", async (request) => {
    const input = parseInput(requestEmailCodeSchema, request.body);
    return auth.requestRegisterCode(input.email, request.ip);
  });

  app.post("/api/auth/register", async (request, reply) => {
    const input = parseInput(registerRequestSchema, request.body);
    const grant = await auth.register(input, request.ip);
    setSession(reply, grant);
    return reply.code(201).send({ user: grant.user });
  });

  app.post("/api/auth/login", async (request, reply) => {
    const input = parseInput(loginRequestSchema, request.body);
    const grant = await auth.login(input, request.ip);
    setSession(reply, grant);
    return { user: grant.user };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    await auth.logout(cookieValue(request, SESSION_COOKIE));
    reply.header("set-cookie", sessionCookie("", 0, env.cookieSecure));
    return { ok: true };
  });

  app.get("/api/auth/me", async (request) => {
    // 未登录不算错误：返回 200 { user: null }，前端首屏据此显示登录页，
    // 不用去请求一个必然 401 的接口（浏览器会把每个 401 记成控制台报错）。
    const viaSession = await auth.sessionUser(cookieValue(request, SESSION_COOKIE));
    if (viaSession) return { user: viaSession };
    if (env.allowHeaderAuth) {
      const userId = headerValue(request.headers["x-user-id"]);
      if (userId) return { user: await chats.requireUser(userId) };
    }
    return { user: null };
  });

  app.post("/api/auth/password/code", async (request) => {
    const input = parseInput(requestEmailCodeSchema, request.body);
    return auth.requestResetCode(input.email, request.ip);
  });

  app.post("/api/auth/password/reset", async (request) => {
    const input = parseInput(resetPasswordSchema, request.body);
    await auth.resetPassword(input, request.ip);
    return { ok: true };
  });

  app.post("/api/auth/password/change", async (request) => {
    const user = await currentUser(request);
    const input = parseInput(changePasswordSchema, request.body);
    await auth.changePassword(user.id, input);
    // 改密后所有会话都失效（含当前），前端会回到登录页。
    return { ok: true };
  });

  /* --------------------------- models v6 ----------------------------- */

  app.get("/api/models", async (request) => {
    const user = await currentUser(request);
    return { models: await chats.listUserModels(user.id) };
  });

  app.post("/api/models", async (request, reply) => {
    const user = await currentUser(request);
    const input = parseInput(createModelSchema, request.body);
    return reply.code(201).send({ model: await chats.createUserModel(user.id, input) });
  });

  app.patch("/api/models/:modelId", async (request) => {
    const user = await currentUser(request);
    const { modelId } = request.params as { modelId: string };
    const input = parseInput(updateModelSchema, request.body);
    return { model: await chats.updateUserModel(user.id, modelId, input) };
  });

  app.delete("/api/models/:modelId", async (request) => {
    const user = await currentUser(request);
    const { modelId } = request.params as { modelId: string };
    await chats.deleteUserModel(user.id, modelId);
    return { deleted: true };
  });

  app.get("/api/model-providers", async (request) => {
    await currentUser(request);
    return { providers: chats.listModelProviders() };
  });

  app.post("/api/models/discover", async (request) => {
    await currentUser(request);
    const input = parseInput(discoverModelsSchema, request.body);
    return chats.discoverModels(input);
  });

  app.get("/api/bootstrap", async (request) => {
    const user = await currentUser(request);
    return chats.bootstrap(user.id);
  });

  app.get("/api/http-logs", async (request): Promise<HttpLogsResponse> => {
    const user = await currentUser(request);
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
    const user = await currentUser(request);
    const input = parseInput(createWorkspaceSchema, request.body);
    const workspace = await chats.createWorkspace(user.id, input);
    return reply.code(201).send({ workspace });
  });

  app.patch("/api/workspaces/:workspaceId", async (request) => {
    const user = await currentUser(request);
    const { workspaceId } = request.params as { workspaceId: string };
    const input = parseInput(updateWorkspaceSchema, request.body);
    return { workspace: await chats.renameWorkspace(user.id, workspaceId, input.name) };
  });

  /* ------------------------------ devices --------------------------- */

  app.get("/api/devices", async (request) => {
    const user = await currentUser(request);
    return { devices: await chats.listDevices(user.id) };
  });

  app.post("/api/devices", async (request, reply) => {
    const user = await currentUser(request);
    const input = parseInput(createDeviceSchema, { ...(request.body as object), userId: user.id });
    return reply.code(201).send(await chats.createDevice(user.id, input.name, input.visibility ?? "private"));
  });

  /** 重新签发 Runner 凭证：对话框关闭后仍能拿回启动命令。 */
  app.post("/api/devices/:deviceId/token", async (request) => {
    const user = await currentUser(request);
    const { deviceId } = request.params as { deviceId: string };
    return chats.deviceToken(user.id, deviceId);
  });

  app.patch("/api/devices/:deviceId", async (request) => {
    const user = await currentUser(request);
    const { deviceId } = request.params as { deviceId: string };
    const input = parseInput(renameDeviceSchema, request.body);
    return { device: await chats.renameDevice(user.id, deviceId, input.name) };
  });

  app.get("/api/devices/:deviceId/directories", async (request) => {
    const user = await currentUser(request);
    const { deviceId } = request.params as { deviceId: string };
    const query = request.query as Record<string, string | string[] | undefined>;
    const dirPath = typeof query.path === "string" ? query.path : undefined;
    return chats.listDeviceDirectories(user.id, deviceId, dirPath);
  });

  app.delete("/api/devices/:deviceId", async (request) => {
    const user = await currentUser(request);
    const { deviceId } = request.params as { deviceId: string };
    return { device: await chats.revokeDevice(user.id, deviceId) };
  });

  /** 把某个工作区所在的设备挂到会话里，Agent 之后可以在该设备上执行工具。 */
  app.get("/api/conversations/:conversationId/devices", async (request) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    return { devices: await chats.listThreadDevices(user.id, conversationId) };
  });

  app.post("/api/conversations/:conversationId/devices", async (request, reply) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    const input = parseInput(enrollDeviceSchema, request.body);
    return reply.code(201).send(await chats.enrollDevice(user.id, conversationId, input.workspaceId));
  });

  /** 移除会话额外挂载的工作区（主工作区不可移除）。 */
  app.delete("/api/conversations/:conversationId/devices/:deviceId", async (request) => {
    const user = await currentUser(request);
    const { conversationId, deviceId } = request.params as { conversationId: string; deviceId: string };
    return chats.removeDevice(user.id, conversationId, deviceId);
  });

  app.post("/api/conversations", async (request, reply) => {
    const user = await currentUser(request);
    const input = parseInput(createConversationSchema, request.body);
    const conversation = await chats.createConversation(user.id, input);
    return reply.code(201).send({ conversation });
  });

  app.patch("/api/conversations/:conversationId", async (request) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    const input = parseInput(updateConversationSchema, request.body);
    return {
      conversation: await chats.updateConversation(user.id, conversationId, input),
    };
  });

  app.get("/api/conversations/:conversationId/schedules", async (request) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    return { schedules: await chats.listSchedules(user.id, conversationId) };
  });

  app.patch("/api/schedules/:scheduleId", async (request) => {
    const user = await currentUser(request);
    const { scheduleId } = request.params as { scheduleId: string };
    const input = parseInput(updateScheduleSchema, request.body);
    return { schedule: await chats.updateSchedule(user.id, scheduleId, input) };
  });

  app.delete("/api/schedules/:scheduleId", async (request, reply) => {
    const user = await currentUser(request);
    const { scheduleId } = request.params as { scheduleId: string };
    await chats.deleteSchedule(user.id, scheduleId);
    return reply.code(204).send();
  });

  /** 执行轨迹：运行、消息（含工具步骤）、事件、LLM 请求体、子智能体。 */
  app.get("/api/conversations/:conversationId/subagents/:childThreadId/trace", async (request): Promise<ConversationTraceDto> => {
    const user = await currentUser(request);
    const { conversationId, childThreadId } = request.params as { conversationId: string; childThreadId: string };
    return chats.subagentTrace(user.id, conversationId, childThreadId);
  });

  app.get("/api/conversations/:conversationId/trace", async (request): Promise<ConversationTraceDto> => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    const query = request.query as Record<string, string | string[] | undefined>;
    return chats.conversationTrace(user.id, conversationId, headerValue(query.runId));
  });

  /** 会话分叉：复制到某个消息为止的历史到新会话。 */
  app.post("/api/conversations/:conversationId/fork", async (request, reply) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    const input = parseInput(forkConversationSchema, request.body);
    return reply.code(201).send({ conversation: await chats.forkConversation(user.id, conversationId, input) });
  });

  app.get("/api/conversations/:conversationId/attachments", async (request) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    return { attachments: await chats.listAttachments(user.id, conversationId) };
  });

  app.delete("/api/conversations/:conversationId/attachments/:attachmentId", async (request, reply) => {
    const user = await currentUser(request);
    const { conversationId, attachmentId } = request.params as { conversationId: string; attachmentId: string };
    await chats.removeAttachment(user.id, conversationId, attachmentId);
    return reply.code(204).send();
  });

  /** multipart 上传（字段名 file，可多个）；文件写入工作区 .web-agent/uploads/<会话>/。 */
  app.post("/api/conversations/:conversationId/attachments", async (request, reply) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    const files: Array<{ filename: string; mimeType: string | null; data: Buffer }> = [];
    for await (const part of request.files()) {
      if (part.fieldname !== "file") {
        await part.toBuffer();
        continue;
      }
      files.push({
        filename: sanitizeFilename(part.filename),
        mimeType: part.mimetype || null,
        data: await part.toBuffer(),
      });
    }
    if (files.length === 0) {
      throw new AppError(400, "UPLOAD_EMPTY", "没有收到文件（字段名应为 file）");
    }
    const attachments: AttachmentDto[] = await chats.uploadAttachments(user.id, conversationId, files);
    return reply.code(201).send({ attachments });
  });

  app.get("/api/approvals", async (request) => {
    const user = await currentUser(request);
    return { approvals: await chats.listPendingApprovals(user.id) };
  });

  app.post("/api/approvals/:approvalId/decision", async (request) => {
    const user = await currentUser(request);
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

  app.get("/api/questions", async (request) => {
    const user = await currentUser(request);
    return { questions: await chats.listPendingQuestions(user.id) };
  });

  app.post("/api/questions/:questionId/reply", async (request) => {
    const user = await currentUser(request);
    const { questionId } = request.params as { questionId: string };
    const input = parseInput(userQuestionReplySchema, request.body);
    return { question: await chats.replyQuestion(user.id, questionId, input) };
  });

  app.get("/api/conversations/:conversationId/messages", async (request) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    return chats.getMessages(user.id, conversationId);
  });

  app.post("/api/conversations/:conversationId/runs", async (request) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    const input = parseInput(sendMessageSchema, request.body);
    return chats.sendMessage(
      user.id,
      conversationId,
      input.content,
      input.modelId,
      input.attachmentIds ?? [],
    );
  });

  /** 删除会话（admin 索引 + 引擎线程）。 */
  app.delete("/api/conversations/:conversationId", async (request) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    await chats.deleteConversation(user.id, conversationId);
    return { deleted: true };
  });

  /** 重新生成：丢掉最后一轮的回答，用同一条用户消息再跑一次。 */
  app.post("/api/conversations/:conversationId/retry", async (request, reply) => {
    const user = await currentUser(request);
    const { conversationId } = request.params as { conversationId: string };
    const body = (request.body ?? {}) as { modelId?: string };
    return reply.code(202).send(await chats.retryRun(user.id, conversationId, body.modelId));
  });

  app.get(
    "/api/conversations/:conversationId/runs/:runId/events",
    async (request, reply) => {
      const { conversationId, runId } = request.params as {
        conversationId: string;
        runId: string;
      };
      // EventSource 同源请求会自动带 cookie；脚本/测试仍可用 x-user-id 或 ?userId=。
      const query = request.query as Record<string, string | string[] | undefined>;
      const cookieUser = await auth.sessionUser(cookieValue(request, SESSION_COOKIE));
      const headerUserId =
        headerValue(request.headers["x-user-id"]) ?? headerValue(query.userId);
      const user =
        cookieUser ??
        (env.allowHeaderAuth && headerUserId ? await chats.requireUser(headerUserId) : null);
      if (!user) throw new AppError(401, "UNAUTHENTICATED", "请先登录");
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
      const user = await currentUser(request);
      const { conversationId, runId } = request.params as {
        conversationId: string;
        runId: string;
      };
      return { run: await chats.cancelRun(user.id, conversationId, runId) };
    },
  );

  return app;
}
