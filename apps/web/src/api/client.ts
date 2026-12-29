import type {
  AttachmentDto,
  ApprovalDto,
  ApprovalDecisionInput,
  AuthMeDto,
  BootstrapDto,
  ChangePasswordInput,
  ConversationTraceDto,
  ConversationDto,
  CreateModelInput,
  DeviceCreatedDto,
  DeviceDirectoryDto,
  DeviceDto,
  DeviceTokenDto,
  DiscoverModelsInput,
  DiscoverModelsResultDto,
  ErrorBody,
  EmailCodeSentDto,
  HealthDto,
  ModelDto,
  ModelProviderPresetDto,
  PermissionMode,
  RegisterRequest,
  ResetPasswordInput,
  RunEvent,
  ScheduledTaskDto,
  SendMessageResponse,
  SessionUserDto,
  ThreadMessagesDto,
  ForkConversationInput,
  ThreadDeviceDto,
  UpdateConversationInput,
  UpdateModelInput,
  UpdateScheduleInput,
  UserQuestionDto,
  UserQuestionReplyInput,
  WorkspaceDto,
} from "@web-agent/contracts";

export class ApiClientError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

let currentUserId: string | null = null;

/** v1 has no login yet: the frontend tells the admin API which seeded user it is. */
export function setApiUserId(userId: string | null): void {
  currentUserId = userId;
}

export function getApiUserId(): string | null {
  return currentUserId;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  return requestRaw<T>(method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? undefined : "application/json");
}

async function requestRaw<T>(
  method: string,
  path: string,
  body: BodyInit | undefined,
  bodyContentType: string | undefined,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        ...(currentUserId ? { "x-user-id": currentUserId } : {}),
        ...(bodyContentType ? { "content-type": bodyContentType } : {}),
      },
      body,
    });
  } catch {
    throw new ApiClientError("无法连接本地服务，请确认管理端已经启动", "NETWORK_ERROR", 0);
  }

  let payload: unknown = null;
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  } else {
    payload = await response.text().catch(() => "");
  }

  if (!response.ok) {
    const error = (payload as ErrorBody | null)?.error;
    throw new ApiClientError(
      error?.message ?? `请求失败（${response.status}）`,
      error?.code ?? `HTTP_${response.status}`,
      response.status,
    );
  }
  return payload as T;
}

export const api = {
  health: () => request<HealthDto>("GET", "/api/health"),

  bootstrap: () => request<BootstrapDto>("GET", "/api/bootstrap"),

  /* ------------------------------ auth v6 --------------------------- */

  me: () => request<SessionUserDto>("GET", "/api/auth/me"),

  login: (account: string, password: string) =>
    request<AuthMeDto>("POST", "/api/auth/login", { account, password }),

  logout: () => request<{ ok: true }>("POST", "/api/auth/logout"),

  requestRegisterCode: (email: string) =>
    request<EmailCodeSentDto>("POST", "/api/auth/register/code", { email }),

  register: (input: RegisterRequest) => request<AuthMeDto>("POST", "/api/auth/register", input),

  requestResetCode: (email: string) =>
    request<EmailCodeSentDto>("POST", "/api/auth/password/code", { email }),

  resetPassword: (input: ResetPasswordInput) =>
    request<{ ok: true }>("POST", "/api/auth/password/reset", input),

  changePassword: (input: ChangePasswordInput) =>
    request<{ ok: true }>("POST", "/api/auth/password/change", input),

  /* ----------------------------- models v6 -------------------------- */

  listModels: () => request<{ models: ModelDto[] }>("GET", "/api/models"),

  createModel: (input: CreateModelInput) =>
    request<{ model: ModelDto }>("POST", "/api/models", input),

  updateModel: (modelId: string, input: UpdateModelInput) =>
    request<{ model: ModelDto }>("PATCH", `/api/models/${encodeURIComponent(modelId)}`, input),

  deleteModel: (modelId: string) =>
    request<{ deleted: true }>("DELETE", `/api/models/${encodeURIComponent(modelId)}`),

  /* ------------------------- conversation mgmt ---------------------- */

  deleteConversation: (conversationId: string) =>
    request<{ deleted: true }>("DELETE", `/api/conversations/${encodeURIComponent(conversationId)}`),

  retryConversation: (conversationId: string, modelId?: string) =>
    request<SendMessageResponse>(
      "POST",
      `/api/conversations/${encodeURIComponent(conversationId)}/retry`,
      { modelId },
    ),

  createWorkspace: (input: { path: string; deviceId?: string }) =>
    request<{ workspace: WorkspaceDto }>("POST", "/api/workspaces", input),

  /* ------------------------------ devices --------------------------- */

  listDevices: () => request<{ devices: DeviceDto[] }>("GET", "/api/devices"),

  createDevice: (name: string, visibility: "private" | "public" = "private") =>
    request<DeviceCreatedDto>("POST", "/api/devices", { name, visibility }),

  revokeDevice: (deviceId: string) =>
    request<{ device: DeviceDto }>("DELETE", `/api/devices/${encodeURIComponent(deviceId)}`),

  renameDevice: (deviceId: string, name: string) =>
    request<{ device: DeviceDto }>("PATCH", `/api/devices/${encodeURIComponent(deviceId)}`, { name }),

  listDeviceDirectories: (deviceId: string, dirPath?: string) =>
    request<DeviceDirectoryDto>(
      "GET",
      `/api/devices/${encodeURIComponent(deviceId)}/directories${dirPath ? `?path=${encodeURIComponent(dirPath)}` : ""}`,
    ),

  deviceToken: (deviceId: string) =>
    request<DeviceTokenDto>("POST", `/api/devices/${encodeURIComponent(deviceId)}/token`),

  threadDevices: (conversationId: string) =>
    request<{ devices: ThreadDeviceDto[] }>(
      "GET",
      `/api/conversations/${encodeURIComponent(conversationId)}/devices`,
    ),

  enrollDevice: (conversationId: string, workspaceId: string) =>
    request<{ deviceId: string }>(
      "POST",
      `/api/conversations/${encodeURIComponent(conversationId)}/devices`,
      { workspaceId },
    ),

  removeConversationDevice: (conversationId: string, deviceId: string) =>
    request<{ removed: boolean }>(
      "DELETE",
      `/api/conversations/${encodeURIComponent(conversationId)}/devices/${encodeURIComponent(deviceId)}`,
    ),

  renameWorkspace: (workspaceId: string, name: string) =>
    request<{ workspace: WorkspaceDto }>(
      "PATCH",
      `/api/workspaces/${encodeURIComponent(workspaceId)}`,
      { name },
    ),

  createConversation: (input: { workspaceId: string; modelId: string; permissionMode?: PermissionMode }) =>
    request<{ conversation: ConversationDto }>("POST", "/api/conversations", input),

  updateConversation: (conversationId: string, input: UpdateConversationInput) =>
    request<{ conversation: ConversationDto }>(
      "PATCH",
      `/api/conversations/${encodeURIComponent(conversationId)}`,
      input,
    ),

  listModelProviders: () => request<{ providers: ModelProviderPresetDto[] }>("GET", "/api/model-providers"),

  discoverModels: (input: DiscoverModelsInput) =>
    request<DiscoverModelsResultDto>("POST", "/api/models/discover", input),

  listApprovals: () => request<{ approvals: ApprovalDto[] }>("GET", "/api/approvals"),

  decideApproval: (approvalId: string, input: ApprovalDecisionInput) =>
    request<{ approval: ApprovalDto }>(
      "POST",
      `/api/approvals/${encodeURIComponent(approvalId)}/decision`,
      input,
    ),

  listQuestions: () => request<{ questions: UserQuestionDto[] }>("GET", "/api/questions"),

  replyQuestion: (questionId: string, input: UserQuestionReplyInput) =>
    request<{ question: UserQuestionDto }>(
      "POST",
      `/api/questions/${encodeURIComponent(questionId)}/reply`,
      input,
    ),

  getMessages: (conversationId: string) =>
    request<ThreadMessagesDto>(
      "GET",
      `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
    ),

  sendMessage: (conversationId: string, content: string, modelId: string, attachmentIds: string[] = []) =>
    request<SendMessageResponse>(
      "POST",
      `/api/conversations/${encodeURIComponent(conversationId)}/runs`,
      { content, modelId, attachmentIds },
    ),

  /* --------------------------- trace / fork ------------------------ */

  trace: (conversationId: string, runId?: string | null) =>
    request<ConversationTraceDto>(
      "GET",
      `/api/conversations/${encodeURIComponent(conversationId)}/trace${runId ? `?runId=${encodeURIComponent(runId)}` : ""}`,
    ),

  subagentTrace: (conversationId: string, childThreadId: string) =>
    request<ConversationTraceDto>(
      "GET",
      `/api/conversations/${encodeURIComponent(conversationId)}/subagents/${encodeURIComponent(childThreadId)}/trace`,
    ),

  forkConversation: (conversationId: string, input: ForkConversationInput) =>
    request<{ conversation: ConversationDto }>(
      "POST",
      `/api/conversations/${encodeURIComponent(conversationId)}/fork`,
      input,
    ),

  /* --------------------------- attachments ------------------------- */

  listAttachments: (conversationId: string) =>
    request<{ attachments: AttachmentDto[] }>(
      "GET",
      `/api/conversations/${encodeURIComponent(conversationId)}/attachments`,
    ),

  uploadAttachments: (conversationId: string, files: File[]) => {
    const form = new FormData();
    for (const file of files) form.append("file", file, file.name);
    return requestRaw<{ attachments: AttachmentDto[] }>(
      "POST",
      `/api/conversations/${encodeURIComponent(conversationId)}/attachments`,
      form,
      undefined,
    );
  },

  removeAttachment: (conversationId: string, attachmentId: string) =>
    request<void>(
      "DELETE",
      `/api/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}`,
    ),

  cancelRun: (conversationId: string, runId: string) =>
    request<{ run: { id: string; status: string } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(conversationId)}/runs/${encodeURIComponent(runId)}/cancel`,
    ),

  /* ---------------------------- schedules -------------------------- */

  listSchedules: (conversationId: string) =>
    request<{ schedules: ScheduledTaskDto[] }>(
      "GET",
      `/api/conversations/${encodeURIComponent(conversationId)}/schedules`,
    ),

  updateSchedule: (scheduleId: string, input: UpdateScheduleInput) =>
    request<{ schedule: ScheduledTaskDto }>(
      "PATCH",
      `/api/schedules/${encodeURIComponent(scheduleId)}`,
      input,
    ),

  deleteSchedule: (scheduleId: string) =>
    request<void>("DELETE", `/api/schedules/${encodeURIComponent(scheduleId)}`),
};

export interface RunEventHandlers {
  onOpen?: () => void;
  onEvent: (event: RunEvent) => void;
  onError?: () => void;
}

/**
 * Subscribes to a run.
 *
 * The engine emits default-type SSE messages (`message`), so `onmessage`
 * receives everything and the numeric `id:` is tracked by EventSource itself.
 * On a dropped connection the browser reconnects with Last-Event-ID, and the
 * engine replays only events with a larger id. Terminal events are handled by
 * the caller, which must call the returned close function.
 */
export function subscribeRunEvents(
  conversationId: string,
  runId: string,
  handlers: RunEventHandlers,
): () => void {
  // EventSource cannot send custom headers. Pass the selected local user in
  // the query string, otherwise a Bob run would be authorized as the fallback
  // (Alice) and fail with 404 before a single event arrives.
  const userQuery = currentUserId ? `?userId=${encodeURIComponent(currentUserId)}` : "";
  const url = `/api/conversations/${encodeURIComponent(conversationId)}/runs/${encodeURIComponent(runId)}/events${userQuery}`;
  const source = new EventSource(url);
  let closed = false;

  source.onopen = () => {
    if (!closed) handlers.onOpen?.();
  };
  source.onmessage = (message) => {
    if (closed) return;
    try {
      handlers.onEvent(JSON.parse(message.data) as RunEvent);
    } catch {
      // Ignore a malformed frame; the next frame can still be processed.
    }
  };
  source.onerror = () => {
    // EventSource reconnects by itself; the store only surfaces the status.
    if (!closed) handlers.onError?.();
  };

  return () => {
    closed = true;
    source.close();
  };
}
