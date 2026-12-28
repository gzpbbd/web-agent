import type {
  AddAttachmentInput,
  AttachmentDto,
  CreateRunInput,
  CreateThreadInput,
  ConversationTraceDto,
  DeviceCreatedDto,
  DeviceDirectoryDto,
  DeviceDto,
  ForkThreadDto,
  MountDeviceInput,
  RunDto,
  ScheduledTaskDto,
  UpdateScheduleInput,
  ThreadDeviceDto,
  ThreadMessagesDto,
} from "@web-agent/contracts";
import { localDeviceId } from "@web-agent/contracts";
import { EngineApiError, EngineUnavailableError } from "../domain/errors.ts";

/**
 * Typed HTTP client for the harness engine's internal API.
 * The admin service never reads engine_* tables directly.
 */
export class EngineClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly token: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private async raw(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("x-engine-token", this.token);
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    try {
      return await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new EngineUnavailableError();
    }
  }

  private async errorFrom(response: Response): Promise<EngineApiError> {
    let code = "ENGINE_ERROR";
    let message = `Harness 引擎返回 ${response.status}`;
    try {
      const body = (await response.json()) as {
        error?: { code?: string; message?: string };
      };
      if (body.error?.code) code = body.error.code;
      if (body.error?.message) message = body.error.message;
    } catch {
      // Keep the generic message when the upstream body is not our JSON shape.
    }
    return new EngineApiError(response.status, code, message);
  }

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.raw(path, init);
    if (!response.ok) throw await this.errorFrom(response);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  async health(): Promise<boolean> {
    try {
      const response = await this.raw("/health", { signal: AbortSignal.timeout(1500) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async createThread(input: CreateThreadInput): Promise<void> {
    await this.json("/v1/threads", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  /* ------------------------------ devices --------------------------- */

  async listDevices(userId: string): Promise<DeviceDto[]> {
    const data = await this.json<{ devices: DeviceDto[] }>(
      `/v1/devices?userId=${encodeURIComponent(userId)}`,
    );
    return data.devices;
  }

  async createDevice(userId: string, name: string, visibility: "private" | "public" = "private"): Promise<DeviceCreatedDto> {
    return this.json<DeviceCreatedDto>("/v1/devices", {
      method: "POST",
      body: JSON.stringify({ userId, name, visibility }),
    });
  }

  async renameDevice(userId: string, deviceId: string, name: string): Promise<DeviceDto> {
    const data = await this.json<{ device: DeviceDto }>(
      `/v1/devices/${encodeURIComponent(deviceId)}?userId=${encodeURIComponent(userId)}`,
      { method: "PATCH", body: JSON.stringify({ name }) },
    );
    return data.device;
  }

  async listDeviceDirectories(userId: string, deviceId: string, dirPath?: string): Promise<DeviceDirectoryDto> {
    const query = new URLSearchParams({ userId });
    if (dirPath) query.set("path", dirPath);
    return this.json<DeviceDirectoryDto>(
      `/v1/devices/${encodeURIComponent(deviceId)}/directories?${query.toString()}`,
    );
  }

  async issueDeviceToken(userId: string, deviceId: string): Promise<string> {
    const data = await this.json<{ token: string }>(
      `/v1/devices/${encodeURIComponent(deviceId)}/token?userId=${encodeURIComponent(userId)}`,
      { method: "POST" },
    );
    return data.token;
  }

  async revokeDevice(userId: string, deviceId: string): Promise<DeviceDto> {
    const data = await this.json<{ device: DeviceDto }>(
      `/v1/devices/${encodeURIComponent(deviceId)}?userId=${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    );
    return data.device;
  }

  async mountDevice(threadId: string, input: MountDeviceInput): Promise<void> {
    await this.json(`/v1/threads/${encodeURIComponent(threadId)}/devices`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async threadDevices(threadId: string): Promise<ThreadDeviceDto[]> {
    const data = await this.json<{ devices: ThreadDeviceDto[] }>(
      `/v1/threads/${encodeURIComponent(threadId)}/devices`,
    );
    return data.devices;
  }

  /** Local devices need no Runner; admin can describe them without the engine. */
  localDevice(userId: string): { id: string; name: string } {
    return { id: localDeviceId(userId), name: "本机（引擎所在电脑）" };
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.json(`/v1/threads/${encodeURIComponent(threadId)}`, { method: "DELETE" });
  }

  async threadMessages(threadId: string): Promise<ThreadMessagesDto> {
    return this.json<ThreadMessagesDto>(
      `/v1/threads/${encodeURIComponent(threadId)}/messages`,
    );
  }

  async createRun(threadId: string, input: CreateRunInput): Promise<RunDto> {
    const data = await this.json<{ run: RunDto }>(
      `/v1/threads/${encodeURIComponent(threadId)}/runs`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return data.run;
  }

  /** 重新生成：引擎删掉最后一轮的回答并新建 run（不再插入新的 user 消息）。 */
  async retryThread(
    threadId: string,
    input: { model: CreateRunInput["model"]; permissionMode?: CreateRunInput["permissionMode"] },
  ): Promise<RunDto> {
    const data = await this.json<{ run: RunDto }>(
      `/v1/threads/${encodeURIComponent(threadId)}/retry`,
      { method: "POST", body: JSON.stringify(input) },
    );
    return data.run;
  }

  async threadTrace(threadId: string, runId?: string | null): Promise<ConversationTraceDto> {
    const query = runId ? `?runId=${encodeURIComponent(runId)}` : "";
    return this.json<ConversationTraceDto>(
      `/v1/threads/${encodeURIComponent(threadId)}/trace${query}`,
    );
  }

  async forkThread(
    threadId: string,
    newThreadId: string,
    throughOrdinal: number | null,
  ): Promise<ForkThreadDto> {
    return this.json<ForkThreadDto>(`/v1/threads/${encodeURIComponent(threadId)}/fork`, {
      method: "POST",
      body: JSON.stringify({
        newThreadId,
        ...(throughOrdinal === null ? {} : { throughOrdinal }),
      }),
    });
  }

  async listAttachments(threadId: string): Promise<AttachmentDto[]> {
    const data = await this.json<{ attachments: AttachmentDto[] }>(
      `/v1/threads/${encodeURIComponent(threadId)}/attachments`,
    );
    return data.attachments;
  }

  /** Removes a mounted (non-primary) workspace from a conversation. */
  async removeThreadDevice(threadId: string, deviceId: string): Promise<void> {
    await this.json(
      `/v1/threads/${encodeURIComponent(threadId)}/devices/${encodeURIComponent(deviceId)}`,
      { method: "DELETE" },
    );
  }

  /** Non-primary mounted workspaces for many conversations (sidebar badges). */
  async threadDevicesForThreads(
    threadIds: string[],
  ): Promise<Array<ThreadDeviceDto & { threadId: string }>> {
    if (threadIds.length === 0) return [];
    const data = await this.json<{ devices: Array<ThreadDeviceDto & { threadId: string }> }>(
      `/v1/thread-devices?threadIds=${encodeURIComponent(threadIds.join(","))}`,
    );
    return data.devices;
  }

  async addAttachment(threadId: string, input: AddAttachmentInput): Promise<AttachmentDto> {
    const data = await this.json<{ attachment: AttachmentDto }>(
      `/v1/threads/${encodeURIComponent(threadId)}/attachments`,
      { method: "POST", body: JSON.stringify(input) },
    );
    return data.attachment;
  }

  async deleteAttachment(threadId: string, attachmentId: string): Promise<void> {
    await this.json(`/v1/threads/${encodeURIComponent(threadId)}/attachments/${encodeURIComponent(attachmentId)}`, {
      method: "DELETE",
    });
  }

  async getRun(runId: string): Promise<RunDto> {
    const data = await this.json<{ run: RunDto }>(`/v1/runs/${encodeURIComponent(runId)}`);
    return data.run;
  }

  async cancelRun(runId: string): Promise<RunDto> {
    const data = await this.json<{ run: RunDto }>(
      `/v1/runs/${encodeURIComponent(runId)}/cancel`,
      { method: "POST" },
    );
    return data.run;
  }

  async streamRunEvents(
    runId: string,
    lastEventId: string | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = { accept: "text/event-stream" };
    if (lastEventId) headers["last-event-id"] = lastEventId;
    const response = await this.raw(`/v1/runs/${encodeURIComponent(runId)}/events`, {
      headers,
      signal,
    });
    if (!response.ok) throw await this.errorFrom(response);
    return response;
  }

  /* ---------------------------- schedules --------------------------- */

  async threadSchedules(threadId: string): Promise<ScheduledTaskDto[]> {
    const data = await this.json<{ schedules: ScheduledTaskDto[] }>(
      `/v1/threads/${encodeURIComponent(threadId)}/schedules`,
    );
    return data.schedules;
  }

  async getSchedule(scheduleId: string): Promise<ScheduledTaskDto> {
    const data = await this.json<{ schedule: ScheduledTaskDto }>(
      `/v1/schedules/${encodeURIComponent(scheduleId)}`,
    );
    return data.schedule;
  }

  async updateSchedule(scheduleId: string, input: UpdateScheduleInput): Promise<ScheduledTaskDto> {
    const data = await this.json<{ schedule: ScheduledTaskDto }>(
      `/v1/schedules/${encodeURIComponent(scheduleId)}`,
      { method: "PATCH", body: JSON.stringify(input) },
    );
    return data.schedule;
  }

  async deleteSchedule(scheduleId: string): Promise<void> {
    await this.json(`/v1/schedules/${encodeURIComponent(scheduleId)}`, { method: "DELETE" });
  }
}
