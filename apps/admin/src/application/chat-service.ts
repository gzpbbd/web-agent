import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  AttachmentDto,
  BootstrapDto,
  ApprovalDto,
  ConversationTraceDto,
  ConversationDto,
  CreateModelInput,
  CreateWorkspaceInput,
  DeviceDirectoryDto,
  DiscoverModelsInput,
  DiscoverModelsResultDto,
  ModelProviderPresetDto,
  ScheduledTaskDto,
  UpdateScheduleInput,
  DeviceCreatedDto,
  DeviceDto,
  DeviceSetupDto,
  DeviceTokenDto,
  EngineModelConfig,
  ForkConversationInput,
  ThreadDeviceDto,
  HttpLogDto,
  ModelDto,
  PermissionMode,
  RunDto,
  SendMessageResponse,
  ThreadMessagesDto,
  UpdateConversationInput,
  UpdateModelInput,
  UserDto,
  UserQuestionDto,
  UserQuestionReplyInput,
  WorkspaceDto,
} from "@web-agent/contracts";
import { AppError, EngineApiError } from "../domain/errors.ts";
import { localDeviceId } from "@web-agent/contracts";
import { NEW_CONVERSATION_TITLE, deriveConversationTitle } from "../domain/defaults.ts";
import type { EngineClient } from "../infrastructure/engine-client.ts";
import type { AdminStore, ConversationRecord } from "../infrastructure/admin-store.ts";
import { discoverProviderModels, listModelProviders } from "../infrastructure/model-providers.ts";
import { assertOutboundUrl } from "../domain/outbound-guard.ts";

function toPublicConversation(record: ConversationRecord): ConversationDto {
  return {
    id: record.id,
    title: record.title,
    workspaceId: record.workspaceId,
    workspaceName: record.workspaceName,
    workspacePath: record.workspacePath,
    modelId: record.modelId,
    permissionMode: record.permissionMode,
    forkedFromId: record.forkedFromId,
    forkedAtOrdinal: record.forkedAtOrdinal,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toPublicModel(model: ModelDto): ModelDto {
  return model;
}

/** Keeps the base name, drops path separators / control chars / leading dots. */
export function sanitizeFilename(filename: string): string {
  const base = path.basename(filename.replace(/\\/g, "/"));
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned.slice(0, 120);
}

/**
 * Admin-side use cases for the first-version chat:
 * users/models/workspaces live in admin_* tables; every conversation/message
 * read or write goes through the engine HTTP API.
 */
export class ChatService {
  constructor(
    private readonly store: AdminStore,
    private readonly engine: EngineClient,
    /** Runner 接入信息（仓库路径、网关地址），随设备凭证一起返回给前端。 */
    private readonly deviceSetup: DeviceSetupDto,
    /** v9 安全选项：生产环境对模型 baseUrl / discover 做 SSRF 校验（禁止私网 http）。 */
    private readonly security: { outboundAllowPrivate: boolean } = { outboundAllowPrivate: false },
  ) {}

  /* --------------------------- v9: 限流 / 审计 ---------------------- */

  async hitRateLimit(key: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    return this.store.consumeRateLimit(key, limit, windowSeconds);
  }

  async recordSecurityEvent(ip: string | null, type: string, detail?: Record<string, unknown>): Promise<void> {
    await this.store.recordSecurityEvent({ type, ip, detail: detail ?? null });
  }

  async listSecurityEvents(limit?: number) {
    return this.store.listSecurityEvents(limit);
  }

  /* ------------------------------ users ----------------------------- */

  async bootstrap(requestedUserId?: string): Promise<BootstrapDto> {
    const user = requestedUserId ? await this.store.getUser(requestedUserId) : (await this.store.listUsers())[0];
    if (!user) throw new Error("admin_users 为空：种子用户尚未创建");
    const [models, workspaces, conversations, online] = await Promise.all([
      this.store.listModels(user.id),
      this.store.listWorkspaces(user.id),
      this.store.listConversations(user.id),
      this.engine.health(),
    ]);
    const devices = online ? await this.engine.listDevices(user.id).catch(() => []) : [];
    const deviceNames = new Map(devices.map((device) => [device.id, device.name]));
    // 每个会话额外挂载的工作区（侧栏显示 +N 徽标），一次批量查询；引擎离线时省略。
    const extras = online
      ? await this.engine
          .threadDevicesForThreads(conversations.map((conversation) => conversation.id))
          .catch(() => [])
      : [];
    const extrasByThread = new Map<string, ThreadDeviceDto[]>();
    for (const { threadId, ...device } of extras) {
      const list = extrasByThread.get(threadId) ?? [];
      list.push(device);
      extrasByThread.set(threadId, list);
    }
    return {
      user,
      // v6 起账号是个人登录态，不再有「切换用户」；users 只回自己，避免把别人的用户名/邮箱发给前端。
      users: [user],
      models: models.map(toPublicModel),
      devices,
      workspaces: workspaces.map((workspace) => ({
        ...workspace,
        deviceName: deviceNames.get(workspace.deviceId),
      })),
      conversations: conversations.map((conversation) => ({
        ...toPublicConversation(conversation),
        extraWorkspaces: extrasByThread.get(conversation.id) ?? [],
      })),
      engineOnline: online,
    };
  }

  /* ---------------------------- workspaces -------------------------- */

  /**
   * 第一版创建工作区只收路径：必须是本机已存在的文件夹（不自动创建目录）。
   * 名称默认取文件夹名，后续可在侧栏里改。
   */
  async createWorkspace(userId: string, input: CreateWorkspaceInput): Promise<WorkspaceDto> {
    const user = await this.requireUser(userId);
    const deviceId = input.deviceId ?? localDeviceId(userId);
    const isLocalDevice = deviceId === localDeviceId(userId);

    if (!isLocalDevice) {
      const devices = await this.engine.listDevices(userId);
      const device = devices.find((item) => item.id === deviceId);
      if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "设备不存在或无权访问");
      if (device.visibility === "public") {
        // 公开 runner：每个账号用自己的子目录 <根目录>/<用户名>；已经建过就直接复用。
        const existing = (await this.store.listWorkspaces(userId)).find((item) => item.deviceId === deviceId);
        if (existing) return existing;
        const root = (device.defaultPath || "/workspace").replace(/\/+$/, "");
        const path_ = `${root}/${user.username}`;
        const wsId = `ws_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        return this.store.createWorkspace({ id: wsId, userId, name: device.name, path: path_, deviceId });
      }
    }

    let target = input.path.trim();
    if (isLocalDevice) {
      // 只有本机目录能在这里检查；远程设备的路径要在那台设备上才存在。
      if (!path.isAbsolute(target)) {
        throw new AppError(400, "WORKSPACE_PATH_INVALID", "请输入本机文件夹的绝对路径");
      }
      target = path.resolve(target);
      let stat;
      try {
        stat = await fs.stat(target);
      } catch {
        throw new AppError(400, "WORKSPACE_PATH_NOT_FOUND", "目录不存在，请检查路径");
      }
      if (!stat.isDirectory()) {
        throw new AppError(400, "WORKSPACE_PATH_INVALID", "这个路径不是文件夹");
      }
    } else if (!target) {
      throw new AppError(400, "WORKSPACE_PATH_INVALID", "请输入设备上的目录路径");
    }

    const id = `ws_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const name = path.basename(target) || target;
    return this.store.createWorkspace({ id, userId, name, path: target, deviceId });
  }

  async renameWorkspace(
    userId: string,
    workspaceId: string,
    name: string,
  ): Promise<WorkspaceDto> {
    await this.requireUser(userId);
    const updated = await this.store.renameWorkspace(userId, workspaceId, name.trim());
    if (!updated) throw new AppError(404, "WORKSPACE_NOT_FOUND", "工作区不存在或无权访问");
    return updated;
  }

  /* --------------------------- conversations ------------------------ */

  async createConversation(
    userId: string,
    input: { workspaceId: string; modelId: string; permissionMode?: PermissionMode },
  ): Promise<ConversationDto> {
    await this.requireUser(userId);
    const workspace = await this.store.getWorkspace(userId, input.workspaceId);
    if (!workspace) throw new AppError(404, "WORKSPACE_NOT_FOUND", "工作区不存在或无权访问");
    const model = await this.store.getModelConfig(userId, input.modelId);
    if (!model) throw new AppError(404, "MODEL_NOT_FOUND", "模型配置不存在或无权访问");

    const id = randomUUID();
    await this.engine.createThread({
      id,
      workspace: {
        id: workspace.id,
        name: workspace.name,
        path: workspace.path,
        deviceId: workspace.deviceId,
      },
    });
    try {
      const created = await this.store.createConversation({
        id,
        userId,
        workspaceId: workspace.id,
        modelId: model.id,
        title: NEW_CONVERSATION_TITLE,
        permissionMode: input.permissionMode,
      });
      return toPublicConversation(created);
    } catch (error) {
      await this.engine.deleteThread(id).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Forks a conversation: the engine copies devices / plan / messages up to a
   * safe boundary into a new thread, then the admin row points at it with
   * forked_from_id so the UI can show the lineage.
   */
  async forkConversation(
    userId: string,
    conversationId: string,
    input: ForkConversationInput,
  ): Promise<ConversationDto> {
    const source = await this.requireConversation(userId, conversationId);
    const id = randomUUID();
    const forked = await this.engine.forkThread(conversationId, id, input.throughOrdinal ?? null);
    const created = await this.store.createConversation({
      id,
      userId,
      workspaceId: source.workspaceId,
      modelId: source.modelId,
      title: input.title ?? `${source.title}（分叉）`,
      permissionMode: source.permissionMode,
      forkedFromId: conversationId,
      forkedAtOrdinal: forked.throughOrdinal,
    });
    return toPublicConversation(created);
  }

  async conversationTrace(
    userId: string,
    conversationId: string,
    runId?: string | null,
  ): Promise<ConversationTraceDto> {
    await this.requireConversation(userId, conversationId);
    return this.engine.threadTrace(conversationId, runId);
  }

  /** Trace of a subagent thread; ownership is derived from its parent conversation. */
  async subagentTrace(
    userId: string,
    conversationId: string,
    childThreadId: string,
  ): Promise<ConversationTraceDto> {
    await this.requireConversation(userId, conversationId);
    const trace = await this.engine.threadTrace(childThreadId);
    if (trace.parentThreadId !== conversationId) {
      throw new AppError(404, "SUBAGENT_NOT_FOUND", "子智能体不存在或不属于当前会话");
    }
    return trace;
  }

  /* ---------------------------- schedules -------------------------- */

  async listSchedules(userId: string, conversationId: string): Promise<ScheduledTaskDto[]> {
    await this.requireConversation(userId, conversationId);
    return this.engine.threadSchedules(conversationId);
  }

  /** Updates a scheduled task after checking that its thread belongs to the user. */
  async updateSchedule(
    userId: string,
    scheduleId: string,
    input: UpdateScheduleInput,
  ): Promise<ScheduledTaskDto> {
    const current = await this.engine.getSchedule(scheduleId);
    await this.requireConversation(userId, current.threadId);
    return this.engine.updateSchedule(scheduleId, input);
  }

  async deleteSchedule(userId: string, scheduleId: string): Promise<void> {
    const current = await this.engine.getSchedule(scheduleId);
    await this.requireConversation(userId, current.threadId);
    await this.engine.deleteSchedule(scheduleId);
  }

  /* ---------------------------- attachments ------------------------ */

  async listAttachments(userId: string, conversationId: string): Promise<AttachmentDto[]> {
    await this.requireConversation(userId, conversationId);
    return this.engine.listAttachments(conversationId);
  }

  async removeAttachment(userId: string, conversationId: string, attachmentId: string): Promise<void> {
    const conversation = await this.requireConversation(userId, conversationId);
    const attachments = await this.engine.listAttachments(conversationId);
    const target = attachments.find((item) => item.id === attachmentId);
    if (!target) throw new AppError(404, "ATTACHMENT_NOT_FOUND", "附件不存在");
    if (target.runId) throw new AppError(409, "ATTACHMENT_IN_USE", "附件已随消息发送，无法移除");
    const workspace = await this.store.getWorkspace(userId, conversation.workspaceId);
    if (workspace) {
      await fs.rm(path.join(workspace.path, target.path), { force: true }).catch(() => undefined);
    }
    await this.engine.deleteAttachment(conversationId, attachmentId);
  }

  /** One uploaded file as received by the multipart parser. */
  async uploadAttachments(
    userId: string,
    conversationId: string,
    files: Array<{ filename: string; mimeType: string | null; data: Buffer }>,
  ): Promise<AttachmentDto[]> {
    const conversation = await this.requireConversation(userId, conversationId);
    const workspace = await this.store.getWorkspace(userId, conversation.workspaceId);
    if (!workspace) throw new AppError(404, "WORKSPACE_NOT_FOUND", "工作区不存在");
    if (workspace.deviceId !== localDeviceId(userId)) {
      throw new AppError(
        400,
        "UPLOAD_REMOTE_UNSUPPORTED",
        "暂不支持向远程设备上的工作区上传文件，请使用本机工作区",
      );
    }
    const uploadDir = path.join(workspace.path, ".web-agent", "uploads", conversationId);
    await fs.mkdir(uploadDir, { recursive: true });
    const saved: AttachmentDto[] = [];
    const stamp = Date.now();
    for (const [index, file] of files.entries()) {
      const safeName = sanitizeFilename(file.filename) || `file-${index}`;
      const storedName = `${stamp}-${index}-${safeName}`;
      await fs.writeFile(path.join(uploadDir, storedName), file.data);
      saved.push(
        await this.engine.addAttachment(conversationId, {
          filename: safeName,
          path: `.web-agent/uploads/${conversationId}/${storedName}`,
          mimeType: file.mimeType,
          sizeBytes: file.data.byteLength,
        }),
      );
    }
    return saved;
  }

  /* ------------------------------ devices --------------------------- */

  async listDevices(userId: string): Promise<DeviceDto[]> {
    await this.requireUser(userId);
    return this.engine.listDevices(userId);
  }

  async createDevice(userId: string, name: string, visibility: "private" | "public" = "private"): Promise<DeviceCreatedDto> {
    const user = await this.requireUser(userId);
    if (visibility === "public" && user.role !== "admin") {
      throw new AppError(403, "ADMIN_REQUIRED", "只有管理员可以注册公开设备");
    }
    return { ...(await this.engine.createDevice(userId, name, visibility)), setup: this.deviceSetup };
  }

  /** Re-issues the Runner credential of an existing device (only the owner / admin). */
  async deviceToken(userId: string, deviceId: string): Promise<DeviceTokenDto> {
    await this.requireUser(userId);
    const device = (await this.engine.listDevices(userId)).find((item) => item.id === deviceId);
    if (!device || !device.owned) throw new AppError(403, "DEVICE_FORBIDDEN", "只能为自己名下的设备签发凭证");
    return { token: await this.engine.issueDeviceToken(userId, deviceId), setup: this.deviceSetup };
  }

  async renameDevice(userId: string, deviceId: string, name: string): Promise<DeviceDto> {
    await this.requireUser(userId);
    const device = (await this.engine.listDevices(userId)).find((item) => item.id === deviceId);
    if (!device || !device.owned) throw new AppError(403, "DEVICE_FORBIDDEN", "只能修改自己名下的设备");
    return this.engine.renameDevice(userId, deviceId, name);
  }

  /** v10：目录浏览（工作区文件夹选择器），仅限自己的私有设备。 */
  async listDeviceDirectories(userId: string, deviceId: string, dirPath?: string): Promise<DeviceDirectoryDto> {
    await this.requireUser(userId);
    const device = (await this.engine.listDevices(userId)).find((item) => item.id === deviceId);
    if (!device || !device.owned || device.visibility === "public") {
      throw new AppError(403, "DEVICE_FORBIDDEN", "只能浏览自己私有设备上的目录");
    }
    return this.engine.listDeviceDirectories(userId, deviceId, dirPath);
  }

  async revokeDevice(userId: string, deviceId: string): Promise<DeviceDto> {
    await this.requireUser(userId);
    const device = (await this.engine.listDevices(userId)).find((item) => item.id === deviceId);
    if (!device || !device.owned) throw new AppError(403, "DEVICE_FORBIDDEN", "只能吊销自己名下的设备");
    return this.engine.revokeDevice(userId, deviceId);
  }

  /** Mounts one more device (through one of its workspaces) into a conversation. */
  async listThreadDevices(userId: string, conversationId: string): Promise<ThreadDeviceDto[]> {
    await this.requireConversation(userId, conversationId);
    return this.engine.threadDevices(conversationId);
  }

  async enrollDevice(
    userId: string,
    conversationId: string,
    workspaceId: string,
  ): Promise<{ conversationId: string; workspaceId: string }> {
    await this.requireConversation(userId, conversationId);
    const workspace = await this.store.getWorkspace(userId, workspaceId);
    if (!workspace) throw new AppError(404, "WORKSPACE_NOT_FOUND", "工作区不存在或无权访问");
    await this.engine.mountDevice(conversationId, {
      userId,
      workspace: {
        id: workspace.id,
        name: workspace.name,
        path: workspace.path,
        deviceId: workspace.deviceId,
      },
    });
    return { conversationId, workspaceId };
  }

  /** Removes a mounted (non-primary) workspace from a conversation. */
  async removeDevice(
    userId: string,
    conversationId: string,
    deviceId: string,
  ): Promise<{ removed: boolean }> {
    await this.requireConversation(userId, conversationId);
    await this.engine.removeThreadDevice(conversationId, deviceId);
    return { removed: true };
  }

  async getMessages(userId: string, conversationId: string): Promise<ThreadMessagesDto> {
    await this.requireConversation(userId, conversationId);
    try {
      return await this.engine.threadMessages(conversationId);
    } catch (error) {
      if (error instanceof EngineApiError && error.statusCode === 404) {
        throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在或已删除");
      }
      throw error;
    }
  }

  async listHttpLogs(
    userId: string,
    options: { runId?: string; limit?: number } = {},
  ): Promise<HttpLogDto[]> {
    await this.requireUser(userId);
    return this.store.listHttpLogs(userId, options);
  }

  async sendMessage(
    userId: string,
    conversationId: string,
    content: string,
    modelId: string,
    attachmentIds: string[] = [],
  ): Promise<SendMessageResponse> {
    const conversation = await this.requireConversation(userId, conversationId);
    const model: EngineModelConfig | null = await this.store.getModelConfig(userId, modelId);
    if (!model) throw new AppError(404, "MODEL_NOT_FOUND", "模型配置不存在或无权访问");

    const run = await this.engine.createRun(conversationId, {
      content: content.trim() || "请查看我上传的附件。",
      model,
      permissionMode: conversation.permissionMode,
      attachmentIds,
    });
    const nextTitle =
      conversation.title === NEW_CONVERSATION_TITLE
        ? deriveConversationTitle(content)
        : null;
    const updated =
      (await this.store.touchConversation(userId, conversationId, {
        title: nextTitle,
        modelId: model.id,
      })) ?? conversation;
    return {
      runId: run.id,
      status: run.status,
      conversation: toPublicConversation(updated),
    };
  }

  async cancelRun(
    userId: string,
    conversationId: string,
    runId: string,
  ): Promise<RunDto> {
    await this.requireConversation(userId, conversationId);
    const run = await this.engine.getRun(runId);
    if (run.threadId !== conversationId) {
      throw new AppError(404, "RUN_NOT_FOUND", "运行不存在");
    }
    return this.engine.cancelRun(runId);
  }

  async updatePermissionMode(
    userId: string,
    conversationId: string,
    permissionMode: PermissionMode,
  ): Promise<ConversationDto> {
    await this.requireConversation(userId, conversationId);
    const updated = await this.store.updateConversationPermissionMode(
      userId,
      conversationId,
      permissionMode,
    );
    if (!updated) throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
    return toPublicConversation(updated);
  }

  async updateConversation(
    userId: string,
    conversationId: string,
    input: UpdateConversationInput,
  ): Promise<ConversationDto> {
    let record = await this.requireConversation(userId, conversationId);
    if (input.title !== undefined) {
      record =
        (await this.store.touchConversation(userId, conversationId, {
          title: input.title,
        })) ?? record;
    }
    if (input.permissionMode !== undefined) {
      record =
        (await this.store.updateConversationPermissionMode(
          userId,
          conversationId,
          input.permissionMode,
        )) ?? record;
    }
    return toPublicConversation(record);
  }

  /* --------------------------- v6: models --------------------------- */

  /** 「添加模型」的厂商预设（来自 config/model-providers.json）。 */
  listModelProviders(): ModelProviderPresetDto[] {
    return listModelProviders();
  }

  /** 用用户的 key 调厂商 /models 拉模型列表（失败回退预设，不落库 key）。 */
  async discoverModels(input: DiscoverModelsInput): Promise<DiscoverModelsResultDto> {
    // SSRF 防护：只允许公网 https 地址（本地开发可用 OUTBOUND_ALLOW_PRIVATE 放行 mock）。
    await assertOutboundUrl(input.baseUrl, this.security.outboundAllowPrivate);
    return discoverProviderModels(input);
  }

  async listUserModels(userId: string): Promise<ModelDto[]> {
    await this.requireUser(userId);
    return this.store.listModels(userId);
  }

  async createUserModel(userId: string, input: CreateModelInput): Promise<ModelDto> {
    await this.requireUser(userId);
    await assertOutboundUrl(input.baseUrl, this.security.outboundAllowPrivate);
    return this.store.createUserModel({
      id: `mdl_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      userId,
      provider: input.providerId ?? "custom",
      name: input.name,
      baseUrl: input.baseUrl.replace(/\/+$/, ""),
      apiKey: input.apiKey,
      model: input.model,
      contextWindow: input.contextWindow,
    });
  }

  async updateUserModel(
    userId: string,
    modelId: string,
    input: UpdateModelInput,
  ): Promise<ModelDto> {
    await this.requireUser(userId);
    if (input.baseUrl) await assertOutboundUrl(input.baseUrl, this.security.outboundAllowPrivate);
    const updated = await this.store.updateUserModel(userId, modelId, {
      name: input.name,
      baseUrl: input.baseUrl?.replace(/\/+$/, ""),
      model: input.model,
      contextWindow: input.contextWindow,
      // 留空表示不改 key。
      apiKey: input.apiKey && input.apiKey.trim().length > 0 ? input.apiKey.trim() : null,
    });
    if (!updated) throw new AppError(404, "MODEL_NOT_FOUND", "模型配置不存在或无权访问");
    return updated;
  }

  async deleteUserModel(userId: string, modelId: string): Promise<void> {
    await this.requireUser(userId);
    const config = await this.store.getModelConfig(userId, modelId);
    if (!config) throw new AppError(404, "MODEL_NOT_FOUND", "模型配置不存在或无权访问");
    const used = await this.store.countConversationsUsingModel(userId, modelId);
    if (used > 0) {
      throw new AppError(
        409,
        "MODEL_IN_USE",
        `还有 ${used} 个会话在用这个模型，先删掉或换掉这些会话再删除`,
      );
    }
    await this.store.deleteUserModel(userId, modelId);
  }

  /* ------------------------ v6: conversations ----------------------- */

  async deleteConversation(userId: string, conversationId: string): Promise<void> {
    await this.requireConversation(userId, conversationId);
    try {
      await this.engine.deleteThread(conversationId);
    } catch (error) {
      // 引擎里线程已经不在了也继续删 admin 索引。
      if (!(error instanceof EngineApiError) || error.statusCode !== 404) throw error;
    }
    await this.store.deleteConversation(userId, conversationId);
  }

  /** 重新生成最后一轮：丢掉上次的回答，用同一条用户消息 + 当前模型再跑一次。 */
  async retryRun(
    userId: string,
    conversationId: string,
    modelId?: string,
  ): Promise<SendMessageResponse> {
    const conversation = await this.requireConversation(userId, conversationId);
    const model = await this.store.getModelConfig(userId, modelId ?? conversation.modelId);
    if (!model) throw new AppError(404, "MODEL_NOT_FOUND", "模型配置不存在或无权访问");
    const run = await this.engine.retryThread(conversationId, {
      model,
      permissionMode: conversation.permissionMode,
    });
    const updated =
      (await this.store.touchConversation(userId, conversationId, { modelId: model.id })) ??
      conversation;
    return {
      runId: run.id,
      status: run.status,
      conversation: toPublicConversation(updated),
    };
  }

  async listPendingApprovals(userId: string): Promise<ApprovalDto[]> {
    await this.requireUser(userId);
    return this.store.listPendingApprovals(userId);
  }

  async decideApproval(
    userId: string,
    approvalId: string,
    approved: boolean,
    reason?: string,
  ): Promise<ApprovalDto> {
    await this.requireUser(userId);
    const approval = await this.store.getApproval(approvalId);
    if (!approval) throw new AppError(404, "APPROVAL_NOT_FOUND", "审批请求不存在");
    const conversation = await this.store.getConversation(userId, approval.threadId);
    if (!conversation) throw new AppError(404, "APPROVAL_NOT_FOUND", "审批请求不存在");
    const decided = await this.store.decideApproval(approvalId, {
      approved,
      actor: userId,
      reason: reason ?? null,
    });
    if (!decided) throw new AppError(409, "APPROVAL_ALREADY_DECIDED", "审批请求已处理");
    return decided;
  }

  async listPendingQuestions(userId: string): Promise<UserQuestionDto[]> {
    await this.requireUser(userId);
    return this.store.listPendingQuestions(userId);
  }

  async replyQuestion(
    userId: string,
    questionId: string,
    input: UserQuestionReplyInput,
  ): Promise<UserQuestionDto> {
    await this.requireUser(userId);
    const question = await this.store.getQuestion(questionId);
    if (!question) throw new AppError(404, "QUESTION_NOT_FOUND", "提问不存在或已处理");
    const conversation = await this.store.getConversation(userId, question.threadId);
    if (!conversation) throw new AppError(404, "QUESTION_NOT_FOUND", "提问不存在或已处理");

    if (input.action === "skip") {
      const skipped = await this.store.resolveQuestion(questionId, { status: "skipped", answers: null });
      if (!skipped) throw new AppError(409, "QUESTION_ALREADY_ANSWERED", "该提问已处理");
      return skipped;
    }

    const known = new Set(question.questions.map((item) => item.id));
    const answers = (input.answers ?? []).filter(
      (answer) => known.has(answer.id) && (answer.selected.length > 0 || (answer.custom ?? "").trim().length > 0),
    );
    if (answers.length === 0) throw new AppError(400, "EMPTY_ANSWER", "请选择选项或填写回答");
    const resolved = await this.store.resolveQuestion(questionId, { status: "answered", answers });
    if (!resolved) throw new AppError(409, "QUESTION_ALREADY_ANSWERED", "该提问已处理");
    return resolved;
  }

  async streamRunEvents(
    userId: string,
    conversationId: string,
    runId: string,
    lastEventId: string | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
    await this.requireConversation(userId, conversationId);
    const run = await this.engine.getRun(runId);
    if (run.threadId !== conversationId) {
      throw new AppError(404, "RUN_NOT_FOUND", "运行不存在");
    }
    return this.engine.streamRunEvents(runId, lastEventId, signal);
  }

  /* ------------------------------ helpers --------------------------- */

  async requireUser(userId: string): Promise<UserDto> {
    const user = await this.store.getUser(userId);
    if (!user) throw new AppError(401, "USER_NOT_FOUND", "用户不存在，请选择其他账号");
    return user;
  }

  private async requireConversation(
    userId: string,
    conversationId: string,
  ): Promise<ConversationRecord> {
    const conversation = await this.store.getConversation(userId, conversationId);
    if (!conversation) {
      throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在或无权访问");
    }
    return conversation;
  }
}
