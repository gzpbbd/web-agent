import { randomUUID } from "node:crypto";
import type {
  AddAttachmentInput,
  AttachmentDto,
  DeviceCreatedDto,
  DeviceDirectoryDto,
  DeviceDto,
  EngineModelConfig,
  ForkThreadDto,
  PermissionMode,
  ThreadDeviceDto,
  ThreadMessagesDto,
  WorkspaceSnapshot,
} from "@web-agent/contracts";
import { issueDeviceToken } from "@web-agent/contracts";
import type {
  DeviceRecord,
  EngineStore,
  RunRecord,
  ThreadDeviceRecord,
  ThreadRecord,
} from "../infrastructure/persistence/store.ts";
import { ThreadBusyError } from "../infrastructure/persistence/store.ts";
import type { RunWorker } from "./run-worker.ts";
import type { DeviceInvokePort } from "./device-router.ts";

export interface DeviceServices {
  client: DeviceInvokePort;
  tokenSecret: string;
  /** v9：公网部署默认关掉「引擎所在电脑本身」这个隐式本机设备。 */
  localDeviceEnabled?: boolean;
}

/**
 * Use-cases around one conversation thread and the devices it may use.
 * HTTP routes stay thin and this class is where engine orchestration lives.
 */
export class ThreadService {
  constructor(
    private readonly store: EngineStore,
    private readonly worker: RunWorker,
    private readonly devices: DeviceServices,
  ) {}

  createThread(id: string, workspace: WorkspaceSnapshot): Promise<ThreadRecord> {
    return this.store.createThread(id, workspace);
  }

  async threadMessages(threadId: string): Promise<ThreadMessagesDto | null> {
    return this.store.listThreadMessages(threadId);
  }

  async createRun(
    threadId: string,
    content: string,
    model: EngineModelConfig,
    permissionMode: PermissionMode = "auto",
    attachmentIds: string[] = [],
  ): Promise<RunRecord> {
    const { run } = await this.store.createRunWithUserMessage(
      threadId,
      content,
      model,
      permissionMode,
      attachmentIds,
    );
    this.worker.wake();
    return run;
  }

  /** Copies a conversation up to `throughOrdinal` into `newThreadId`. */
  async forkThread(
    threadId: string,
    newThreadId: string,
    throughOrdinal: number | null,
  ): Promise<ForkThreadDto> {
    const active = await this.store.findActiveRun(threadId);
    if (active) throw new ThreadBusyError();
    const forked = await this.store.forkThread({
      fromThreadId: threadId,
      toThreadId: newThreadId,
      throughOrdinal,
    });
    return {
      threadId: forked.thread.id,
      throughOrdinal: forked.throughOrdinal,
      messageCount: forked.messageCount,
    };
  }

  /* ---------------------------- attachments ------------------------ */

  listAttachments(threadId: string): Promise<AttachmentDto[]> {
    return this.store.listAttachments(threadId);
  }

  async addAttachment(threadId: string, input: AddAttachmentInput): Promise<AttachmentDto> {
    const thread = await this.store.getThread(threadId);
    if (!thread) throw new ThreadNotFoundError();
    const filename = input.path.split("/").pop() ?? "";
    if (input.path !== `.web-agent/uploads/${threadId}/${filename}`) {
      throw new Error("附件路径必须位于 .web-agent/uploads/<threadId>/ 下");
    }
    return this.store.addAttachment({
      id: `att_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      threadId,
      filename: input.filename,
      path: input.path,
      mimeType: input.mimeType ?? null,
      sizeBytes: input.sizeBytes,
    });
  }

  async cancelRun(runId: string): Promise<RunRecord | null> {
    const outcome = await this.store.cancelRun(runId);
    if (outcome.changed && outcome.wasRunning) {
      this.worker.abortActive(runId);
    }
    return outcome.run;
  }

  /** 重新生成最后一轮：删掉上一轮的回答后新建 run（不再插入 user 消息）。 */
  async retryRun(
    threadId: string,
    model: EngineModelConfig,
    permissionMode: PermissionMode = "auto",
  ): Promise<RunRecord> {
    const run = await this.store.retryLastRun(threadId, model, permissionMode);
    if (!run) throw new ThreadNotFoundError();
    this.worker.wake();
    return run;
  }

  /* ------------------------------ devices --------------------------- */

  private async toDeviceDto(device: DeviceRecord, requesterId?: string, canManage = false): Promise<DeviceDto> {
    return {
      id: device.id,
      name: device.name,
      kind: device.kind,
      visibility: device.visibility,
      owned: canManage || device.userId === requesterId,
      platform: device.platform,
      defaultPath: device.defaultPath,
      online:
        device.kind === "local"
          ? true
          : await this.devices.client.isOnline(device.id).catch(() => false),
      lastSeenAt: device.lastSeenAt,
      createdAt: device.createdAt,
    };
  }

  async listDevices(userId: string): Promise<DeviceDto[]> {
    const devices = await this.store.listDevices(userId, this.devices.localDeviceEnabled ?? true);
    return Promise.all(devices.map((device) => this.toDeviceDto(device, userId)));
  }

  /** Registers a Runner device and returns its one-time credential. */
  async createDevice(userId: string, name: string, visibility: "private" | "public" = "private"): Promise<DeviceCreatedDto> {
    const device = await this.store.createDevice({
      id: `dev_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      userId,
      name,
      kind: "runner",
      visibility,
    });
    return {
      device: await this.toDeviceDto(device),
      token: issueDeviceToken(device.id, this.devices.tokenSecret),
    };
  }

  /**
   * Re-issues the credential of an existing Runner device. The token is a
   * deterministic HMAC of the device id, so this returns the same value the
   * device was created with; ownership is checked here so one user can never
   * obtain another user's token.
   */
  async issueDeviceToken(userId: string, deviceId: string): Promise<string | null> {
    const device = await this.store.getOwnedDevice(deviceId, userId);
    if (!device || device.kind !== "runner") return null;
    return issueDeviceToken(device.id, this.devices.tokenSecret);
  }

  async revokeDevice(userId: string, deviceId: string): Promise<DeviceDto | null> {
    const device = await this.store.revokeDevice(deviceId, userId);
    return device ? this.toDeviceDto(device) : null;
  }

  /** v10: rename an owned device (public devices belong to the admin who registered them). */
  async renameDevice(userId: string, deviceId: string, name: string): Promise<DeviceDto | null> {
    const device = await this.store.renameDevice(deviceId, userId, name);
    return device ? this.toDeviceDto(device, userId, true) : null;
  }

  /**
   * v10: 目录浏览（创建工作区时的「选择文件夹」）。
   * 只允许用户自己的私有设备：本机设备直接读目录；runner 设备通过设备总线调 runner 的
   * `list_directory`（只存在于 runner，未注册给模型，模型调不到）。
   */
  async listDeviceDirectory(
    userId: string,
    deviceId: string,
    requestedPath?: string,
  ): Promise<DeviceDirectoryDto | null> {
    const device = await this.store.getDevice(deviceId);
    if (!device || device.userId !== userId || device.visibility === "public") return null;
    const fs = await import("node:fs/promises");
    const nodePath = await import("node:path");
    const os = await import("node:os");
    if (device.kind === "local") {
      const home = os.homedir();
      const start = requestedPath?.trim() ? nodePath.resolve(requestedPath) : home;
      try {
        const entries = await fs.readdir(start, { withFileTypes: true });
        const directories = entries
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
          .map((entry) => entry.name)
          .sort((a, b) => a.localeCompare(b));
        const parent = nodePath.dirname(start) === start ? null : nodePath.dirname(start);
        return { path: start, parent, home, directories };
      } catch {
        return null;
      }
    }
    try {
      const result = await this.devices.client.invoke(
        {
          deviceId,
          tool: "list_directory",
          args: { path: requestedPath ?? "" },
          cwd: requestedPath ?? "/",
          runId: "dir-picker",
          threadId: "dir-picker",
        },
        AbortSignal.timeout(15_000),
      );
      if (!result.ok) return null;
      return JSON.parse(result.content) as DeviceDirectoryDto;
    } catch {
      return null;
    }
  }

  private async toThreadDeviceDto(
    device: ThreadDeviceRecord,
  ): Promise<ThreadDeviceDto & { threadId: string }> {
    return {
      threadId: device.threadId,
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      platform: device.devicePlatform,
      online: device.deviceRevoked
        ? false
        : device.deviceLocal
          ? true
          : await this.devices.client.isOnline(device.deviceId).catch(() => false),
      workspaceId: device.workspaceId,
      workspaceName: device.workspaceName,
      workspacePath: device.workspacePath,
      isPrimary: device.isPrimary,
      revoked: device.deviceRevoked,
    };
  }

  /** Devices mounted into a thread (primary first), with live online status. */
  async listThreadDevices(threadId: string): Promise<ThreadDeviceDto[]> {
    const thread = await this.store.getThread(threadId);
    if (!thread) throw new ThreadNotFoundError();
    const mounted = await this.store.listThreadDevices(threadId);
    const dtos = await Promise.all(mounted.map((device) => this.toThreadDeviceDto(device)));
    return dtos.map(({ threadId: _threadId, ...dto }) => dto);
  }

  /** Non-primary mounted workspaces of many threads at once (sidebar badges). */
  async listExtraThreadDevices(
    threadIds: string[],
  ): Promise<Array<ThreadDeviceDto & { threadId: string }>> {
    const rows = await this.store.listExtraThreadDevices(threadIds);
    return Promise.all(rows.map((row) => this.toThreadDeviceDto(row)));
  }

  /**
   * Removes a mounted (non-primary) workspace from a thread. The primary
   * workspace cannot be detached: it is the thread's default working directory.
   */
  async removeDevice(threadId: string, deviceId: string): Promise<boolean> {
    const thread = await this.store.getThread(threadId);
    if (!thread) throw new ThreadNotFoundError();
    const mounted = await this.store.listThreadDevices(threadId);
    const target = mounted.find((device) => device.deviceId === deviceId);
    if (!target) return false;
    if (target.isPrimary) throw new PrimaryDeviceError();
    return this.store.deleteThreadDevice(threadId, deviceId);
  }

  /**
   * Mounts one more device into a thread. The workspace must belong to the
   * same user as the device; each device appears at most once per thread.
   */
  async mountDevice(
    threadId: string,
    userId: string,
    workspace: WorkspaceSnapshot,
  ): Promise<{ threadId: string; deviceId: string }> {
    const thread = await this.store.getThread(threadId);
    if (!thread) throw new ThreadNotFoundError();
    const device = await this.store.getDevice(workspace.deviceId);
    if (!device || device.userId !== userId) throw new DeviceNotAccessibleError();
    await this.store.addThreadDevice({
      threadId,
      deviceId: device.id,
      deviceName: device.name,
      devicePlatform: device.platform,
      deviceLocal: device.kind === "local",
      deviceRevoked: false,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      workspacePath: workspace.path,
      isPrimary: false,
    });
    return { threadId, deviceId: device.id };
  }
}

export class ThreadNotFoundError extends Error {
  constructor() {
    super("会话不存在");
    this.name = "ThreadNotFoundError";
  }
}

export class DeviceNotAccessibleError extends Error {
  constructor() {
    super("设备不存在或无权访问");
    this.name = "DeviceNotAccessibleError";
  }
}

export class PrimaryDeviceError extends Error {
  constructor() {
    super("主工作区不能移除（它是这个会话的默认工作目录）");
    this.name = "PrimaryDeviceError";
  }
}
