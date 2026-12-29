import { z } from "zod";

/* ------------------------------------------------------------------ */
/*  Request schemas                                                    */
/* ------------------------------------------------------------------ */

export const MAX_MESSAGE_CHARS = 20_000;

// 创建工作区只需要输入一个已存在的本机目录路径；名称取文件夹名，之后可在侧栏修改。
export const createWorkspaceSchema = z.object({
  /** 公开 runner 上由服务端生成 `<根目录>/<用户名>`，可以留空；私有设备/本机必须填。 */
  path: z.string().trim().max(500, "目录路径过长").optional().default(""),
  // 省略时默认为本机设备（引擎所在电脑）。指定时路径位于该设备上。
  deviceId: z.string().min(1).optional(),
});

export const enrollDeviceSchema = z.object({
  workspaceId: z.string().min(1),
});

export const createDeviceSchema = z.object({
  userId: z.string().min(1),
  name: z.string().trim().min(1, "请输入设备名称").max(40, "设备名称过长"),
  /** 公开设备（仅管理员可建）：所有用户都能用它的工作区；默认私有。 */
  visibility: z.enum(["private", "public"]).optional(),
});

/** v10：给设备改名。 */
export const renameDeviceSchema = z.object({
  name: z.string().trim().min(1, "请输入设备名称").max(40, "设备名称过长"),
});

/* --------------------------- v6: accounts -------------------------- */

export const emailSchema = z.string().trim().toLowerCase().email("邮箱格式不正确").max(200);
export const usernameSchema = z
  .string()
  .trim()
  .min(3, "用户名至少 3 个字符")
  .max(24, "用户名最多 24 个字符")
  .regex(/^[a-zA-Z0-9_]+$/, "用户名只能包含字母、数字和下划线");
export const newPasswordSchema = z.string().min(8, "密码至少 8 位").max(200, "密码过长");
export const emailCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, "验证码是 6 位数字");

export const requestEmailCodeSchema = z.object({ email: emailSchema });
export const registerRequestSchema = z.object({
  username: usernameSchema,
  email: emailSchema,
  code: emailCodeSchema,
  password: newPasswordSchema,
});
export const loginRequestSchema = z.object({
  /** 用户名或邮箱，都可以。 */
  account: z.string().trim().min(1, "请输入用户名或邮箱").max(200),
  password: z.string().min(1, "请输入密码").max(200),
});
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "请输入当前密码").max(200),
  newPassword: newPasswordSchema,
});
export const resetPasswordSchema = z.object({
  email: emailSchema,
  code: emailCodeSchema,
  newPassword: newPasswordSchema,
});

/* --------------------------- v6: models ---------------------------- */

export const createModelSchema = z.object({
  providerId: z.string().trim().max(40).optional(),
  name: z.string().trim().min(1, "请输入名称").max(60),
  baseUrl: z.string().trim().url("Base URL 必须是合法地址（如 https://api.deepseek.com）").max(300),
  model: z.string().trim().min(1, "请输入模型 ID").max(120),
  apiKey: z.string().trim().min(1, "请输入 API Key").max(600),
  contextWindow: z.coerce.number().int().min(1000).max(20_000_000).default(128_000),
});
export const updateModelSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  baseUrl: z.string().trim().url().max(300).optional(),
  model: z.string().trim().min(1).max(120).optional(),
  /** 留空表示不修改已保存的 key。 */
  apiKey: z.string().trim().max(600).optional(),
  contextWindow: z.coerce.number().int().min(1000).max(20_000_000).optional(),
});
export const renameConversationSchema = z.object({
  title: z.string().trim().min(1, "标题不能为空").max(200, "标题最多 200 个字符"),
});

export type RegisterRequest = z.infer<typeof registerRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type CreateModelInput = z.infer<typeof createModelSchema>;
export type UpdateModelInput = z.infer<typeof updateModelSchema>;

/* ------------------- v8+: 模型厂商预设与模型发现 ------------------- */

export const discoverModelsSchema = z.object({
  providerId: z.string().trim().max(40).optional(),
  baseUrl: z.string().trim().url("Base URL 必须是合法地址（如 https://api.deepseek.com）").max(300),
  apiKey: z.string().trim().min(1, "请输入 API Key").max(600),
});
export type DiscoverModelsInput = z.infer<typeof discoverModelsSchema>;

export const userIdQuerySchema = z.object({ userId: z.string().min(1) });

export const updateWorkspaceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "工作区名称不能为空")
    .max(60, "工作区名称最多 60 个字符"),
});

export const createConversationSchema = z.object({
  workspaceId: z.string().min(1),
  modelId: z.string().min(1),
  /** 新会话的初始权限模式；省略时用默认 auto。 */
  permissionMode: z.enum(["full-access", "auto", "manual"]).optional(),
});

// A message needs text, or at least one uploaded attachment (consumed by this run).
const messageContentSchema = z
  .string()
  .trim()
  .max(MAX_MESSAGE_CHARS, `消息最多 ${MAX_MESSAGE_CHARS} 个字符`);
const attachmentIdsSchema = z.array(z.string().min(1)).max(10).optional();
function requireContentOrAttachments(
  value: { content: string; attachmentIds?: string[] },
  ctx: z.RefinementCtx,
): void {
  if (!value.content && !value.attachmentIds?.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["content"], message: "消息不能为空" });
  }
}

export const sendMessageSchema = z
  .object({
    content: messageContentSchema,
    modelId: z.string().min(1, "请选择模型"),
    attachmentIds: attachmentIdsSchema,
  })
  .superRefine(requireContentOrAttachments);

export const workspaceSnapshotSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  deviceId: z.string().min(1),
});

export const mountDeviceSchema = z.object({
  userId: z.string().min(1),
  workspace: workspaceSnapshotSchema,
});

export const createThreadSchema = z.object({
  id: z.string().uuid(),
  workspace: workspaceSnapshotSchema,
});

export const modelConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  baseUrl: z.string().url(),
  apiKey: z.string().min(1),
  model: z.string().min(1),
  contextWindow: z.coerce.number().int().positive().default(128_000),
});

export const createRunSchema = z.object({
  content: messageContentSchema,
  model: modelConfigSchema,
  permissionMode: z.enum(["full-access", "auto", "manual"]).default("auto"),
  attachmentIds: attachmentIdsSchema,
}).superRefine(requireContentOrAttachments);

export const permissionModeSchema = z.enum(["full-access", "auto", "manual"]);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

export const updateConversationSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  permissionMode: permissionModeSchema.optional(),
});
export type UpdateConversationInput = z.infer<typeof updateConversationSchema>;

export const updateScheduleSchema = z.object({
  enabled: z.boolean().optional(),
  cron: z.string().trim().min(1).max(120).optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
});
export type UpdateScheduleInput = z.infer<typeof updateScheduleSchema>;

export const approvalDecisionSchema = z.object({
  approved: z.boolean(),
  reason: z.string().trim().max(500).optional(),
});
export type ApprovalDecisionInput = z.infer<typeof approvalDecisionSchema>;

export const userQuestionAnswerSchema = z.object({
  id: z.string().trim().min(1).max(64),
  selected: z.array(z.string().trim().min(1).max(200)).max(8).default([]),
  custom: z.string().trim().max(2000).optional(),
});
export type UserQuestionAnswerInput = z.infer<typeof userQuestionAnswerSchema>;

/** 前端提交 ask_user 提问的回复：整批回答，或整批跳过。 */
export const userQuestionReplySchema = z.object({
  action: z.enum(["answer", "skip"]),
  answers: z.array(userQuestionAnswerSchema).max(3).optional(),
});
export type UserQuestionReplyInput = z.infer<typeof userQuestionReplySchema>;

export const forkConversationSchema = z.object({
  /** Inclusive engine_messages.ordinal; omitted = fork the whole answered history. */
  throughOrdinal: z.coerce.number().int().min(0).optional(),
  title: z.string().trim().min(1).max(200).optional(),
});
export type ForkConversationInput = z.infer<typeof forkConversationSchema>;

export const addAttachmentSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  /** Workspace-relative path under .web-agent/uploads/. */
  path: z.string().trim().min(1).max(500),
  mimeType: z.string().trim().max(120).nullable().optional(),
  sizeBytes: z.coerce.number().int().min(0).max(50 * 1024 * 1024),
});
export type AddAttachmentInput = z.infer<typeof addAttachmentSchema>;

export type CreateWorkspaceInput = z.infer<typeof createWorkspaceSchema>;
export type EnrollDeviceInput = z.infer<typeof enrollDeviceSchema>;
export type CreateDeviceInput = z.infer<typeof createDeviceSchema>;
export type MountDeviceInput = z.infer<typeof mountDeviceSchema>;
export type UpdateWorkspaceInput = z.infer<typeof updateWorkspaceSchema>;
export type CreateConversationInput = z.infer<typeof createConversationSchema>;
export type SendMessageInput = z.infer<typeof sendMessageSchema>;
export type WorkspaceSnapshot = z.infer<typeof workspaceSnapshotSchema>;
export type CreateThreadInput = z.infer<typeof createThreadSchema>;
export type EngineModelConfig = z.infer<typeof modelConfigSchema>;
export type CreateRunInput = z.infer<typeof createRunSchema>;

/* ------------------------------------------------------------------ */
/*  DTOs                                                               */
/* ------------------------------------------------------------------ */

export interface UserDto {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  emailVerified: boolean;
  /** v9：管理员（可创建/管理公开设备）。 */
  role: "user" | "admin";
  createdAt: string;
}

export interface ModelDto {
  id: string;
  /** v10：所属厂商（config/model-providers.json 的 id，如 deepseek / bigmodel-coding / custom）。 */
  provider: string;
  name: string;
  baseUrl: string;
  model: string;
  contextWindow: number;
  /** 打码后的 API Key（如 sk-…abcd），用于设置页回显；永远不返回明文。 */
  apiKeyHint: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 「添加模型」里的厂商预设（config/model-providers.json）。 */
export interface ModelProviderPresetDto {
  id: string;
  name: string;
  /** OpenAI 兼容 Base URL；自定义厂商为空串，由用户自己填。 */
  baseUrl: string;
  /** 一句话说明（怎么申请 key / 适合谁）。 */
  hint: string;
  /** 申请 API Key 的页面。 */
  keyUrl?: string;
  /** 用户没填 / 厂商没返回上下文窗口时的默认值。 */
  defaultContextWindow: number;
  /** 按模型 id 的上下文窗口（v10；厂商没返回时用它给每个模型各自的合适值）。 */
  modelContextWindows?: Record<string, number>;
  /** 拉不到 /models 时的兜底模型列表。 */
  models?: Array<{ id: string; contextWindow?: number }>;
}

export interface DiscoveredModelDto {
  id: string;
  /** 厂商返回的展示名（没有就省略）。 */
  name?: string;
  /** 厂商返回的上下文窗口（没有就省略，前端用预设默认值）。 */
  contextWindow?: number;
}

export interface DiscoverModelsResultDto {
  models: DiscoveredModelDto[];
  /** live = 厂商 /models 实时返回；preset = 预设兜底；none = 都没有。 */
  source: "live" | "preset" | "none";
  /** 拉取失败的原因（有值时仍返回预设列表，也可以手填模型 ID）。 */
  error?: string;
}

/** 邮箱验证码已发送（dev 模式没有 SMTP 时把验证码带回给前端方便本地使用）。 */
export interface EmailCodeSentDto {
  ok: true;
  expiresInSeconds: number;
  devCode?: string;
}

export interface AuthMeDto {
  user: UserDto;
}

/** `GET /api/auth/me` 的返回：未登录时 `user` 为 null（始终 200，不把「没登录」当错误）。 */
export interface SessionUserDto {
  user: UserDto | null;
}

export interface WorkspaceDto {
  id: string;
  name: string;
  path: string;
  /** 工作区所在的设备。 */
  deviceId: string;
  deviceName?: string;
  createdAt: string;
  updatedAt: string;
}

/** 一台可被 Agent 操作的机器：用户电脑或服务器。 */
export interface DeviceDto {
  id: string;
  name: string;
  /** 'local' = 引擎所在电脑本身；'runner' = 通过 Runner 接入的设备。 */
  kind: "local" | "runner";
  /** v9：private = 只有主人可用；public = 管理员注册、所有用户可用（各自子目录）。 */
  visibility: "private" | "public";
  /** 当前请求者能不能管理这台设备（所有者或管理员）。 */
  owned: boolean;
  platform: string | null;
  defaultPath: string | null;
  online: boolean;
  lastSeenAt: string | null;
  createdAt: string;
}

/** 管理端附在设备凭证旁边的接入信息：让启动命令可以直接复制运行。 */
export interface DeviceSetupDto {
  /** 公网 npm 包名：`npx -y <runnerPackage> --server <gatewayUrl> --token …`。 */
  runnerPackage: string;
  /** 管理端所在仓库的绝对路径；从源码运行 Runner 时使用。 */
  repoRoot: string;
  /** Runner 应连接的网关地址：配置了 GATEWAY_PUBLIC_URL 时是公网 wss 地址，否则是本机地址。 */
  gatewayUrl: string;
  /** 未配置公网地址时，局域网内其它电脑可用的地址提示；否则为 null。 */
  lanGatewayUrl: string | null;
  /** Runner Docker 镜像名。 */
  runnerImage: string;
}

export interface DeviceCreatedDto {
  device: DeviceDto;
  /** 用于启动 Runner；管理端可随时为已有设备重新签发（见 DeviceTokenDto）。 */
  token: string;
  setup?: DeviceSetupDto;
}

/** 为已有 Runner 设备重新签发凭证（同一个设备 id 签出的 token 相同）。 */
export interface DeviceTokenDto {
  token: string;
  setup?: DeviceSetupDto;
}

/** 会话里已挂载的一台设备及其工作目录。 */
/** v10：设备目录浏览（工作区文件夹选择器）。 */
export interface DeviceDirectoryDto {
  path: string;
  parent: string | null;
  home: string;
  directories: string[];
}

export interface ThreadDeviceDto {
  deviceId: string;
  deviceName: string;
  platform: string | null;
  online: boolean;
  workspaceId: string;
  workspaceName: string;
  workspacePath: string;
  isPrimary: boolean;
  /** 设备已被删除（吊销）或查不到：只能从会话移除，不能调用。 */
  revoked?: boolean;
}

export interface ConversationDto {
  id: string;
  title: string;
  workspaceId: string;
  workspaceName: string;
  workspacePath: string;
  modelId: string;
  permissionMode: PermissionMode;
  forkedFromId: string | null;
  forkedAtOrdinal: number | null;
  createdAt: string;
  updatedAt: string;
  /** 除主工作区外，这个会话还挂载了哪些工作区（bootstrap 时由引擎批量补上）。 */
  extraWorkspaces?: ThreadDeviceDto[];
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ToolTrace {
  callId: string;
  name: string;
  arguments: unknown;
  ok: boolean;
  resultPreview?: string;
  durationMs?: number;
  /** 本次调用实际发往的设备；内存类工具没有设备。 */
  deviceId?: string;
  errorCode?: string;
}

export interface AssistantMeta {
  model?: string;
  steps?: number;
  tools?: ToolTrace[];
  /** 最后一步的思考原文（DeepSeek / GLM 等 thinking 模型才有）。 */
  reasoning?: string;
  interrupted?: boolean;
  /** Set when the loop stopped because it reached the step budget. */
  stopReason?: "max_steps";
}

export type MessageRole = "user" | "assistant" | "tool";

export interface ToolCallDto {
  id: string;
  name: string;
  /** Raw JSON string, exactly as returned by the model. */
  arguments: string;
}

export interface MessageDto {
  id: string;
  /** Global insertion order; used by context compaction to skip summarized history. */
  ordinal: number;
  role: MessageRole;
  content: string;
  runId: string | null;
  /** Present on intermediate assistant steps that requested tools. */
  toolCalls?: ToolCallDto[];
  /** Present on tool result messages. */
  toolCallId?: string | null;
  name?: string | null;
  createdAt: string;
  usage: TokenUsage | null;
  meta: AssistantMeta | null;
}

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  "completed",
  "failed",
  "cancelled",
];

export interface ActiveRunDto {
  id: string;
  status: RunStatus;
}

export interface ThreadMessagesDto {
  messages: MessageDto[];
  activeRun: ActiveRunDto | null;
  plan: TodoItem[] | null;
}

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface RunDto {
  id: string;
  threadId: string;
  status: RunStatus;
  error: string | null;
  usage: TokenUsage | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  permissionMode: PermissionMode;
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export interface ApprovalDto {
  id: string;
  runId: string;
  threadId: string;
  toolName: string;
  args: Record<string, unknown>;
  risk: string;
  status: ApprovalStatus;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

/* ------------------------------------------------------------------ */
/*  ask_user 提问（独立于审批）                                        */
/* ------------------------------------------------------------------ */

/** 一个可选项：label 是用户看到的文字，也是回答值；description 是一句影响说明。 */
export interface UserQuestionOption {
  label: string;
  description?: string;
}

export interface UserQuestionItem {
  id: string;
  question: string;
  header?: string;
  options?: UserQuestionOption[];
  multiSelect?: boolean;
}

/** 用户对一个问题的回答：选了哪些 label，以及可选的自由输入。 */
export interface UserQuestionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export type UserQuestionStatus = "pending" | "answered" | "skipped" | "expired";

export interface UserQuestionDto {
  id: string;
  runId: string;
  threadId: string;
  questions: UserQuestionItem[];
  answers: UserQuestionAnswer[] | null;
  status: UserQuestionStatus;
  /** 超时 / 取消原因（仅 expired 时有值）。 */
  reason: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface AttachmentDto {
  id: string;
  threadId: string;
  runId: string | null;
  filename: string;
  path: string;
  mimeType: string | null;
  sizeBytes: number;
  createdAt: string;
}

/* ------------------------------------------------------------------ */
/*  Execution trace (view + export)                                    */
/* ------------------------------------------------------------------ */

/** OpenAI-compatible message shape used for LLM request export. */
export interface LlmMessageLike {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
  /** thinking 模型 assistant 消息的思考原文（回传给 API 用）。 */
  reasoning_content?: string;
}

export interface LlmRequestPreview {
  /** "http-log" = the real recorded body; "reconstructed" = rebuilt from DB messages. */
  source: "http-log" | "reconstructed";
  logId?: number;
  url: string | null;
  model: string;
  messages: LlmMessageLike[];
  tools: unknown[];
}

export interface TraceChildDto {
  threadId: string;
  label: string | null;
  runId: string | null;
  status: RunStatus | null;
}

export interface ConversationTraceDto {
  threadId: string;
  /** Set when this is a subagent thread. */
  parentThreadId: string | null;
  /** The run whose events / http logs are included (latest run by default). */
  runId: string | null;
  agentLabel: string | null;
  permissionMode: PermissionMode;
  plan: TodoItem[] | null;
  compactionSummary: string | null;
  compactedThroughOrdinal: number;
  runs: RunDto[];
  /** Full history including tool steps. */
  messages: MessageDto[];
  /** Events of the selected run, without message.delta frames (counted separately). */
  events: RunEvent[];
  deltaEventCount: number;
  httpLogs: HttpLogDto[];
  children: TraceChildDto[];
  /** Last model request of the selected run: real body when logging is on, else rebuilt. */
  llmRequest: LlmRequestPreview | null;
}

export interface ForkThreadDto {
  threadId: string;
  throughOrdinal: number;
  messageCount: number;
}

/* ------------------------------------------------------------------ */
/*  SSE events (default EventSource "message" events)                  */
/* ------------------------------------------------------------------ */

export type RunEvent =
  | { type: "run.started"; runId: string; model: string }
  | {
      type: "context.compacted";
      runId: string;
      fromOrdinal: number;
      toOrdinal: number;
      summaryChars: number;
      beforeTokens: number;
      reason: "pressure" | "overflow";
    }
  | {
      type: "model.retry";
      runId: string;
      attempt: number;
      delayMs: number;
      code: string;
      message: string;
    }
  | {
      type: "approval.requested";
      runId: string;
      approvalId: string;
      toolName: string;
      args: unknown;
      risk: string;
    }
  | {
      type: "approval.decided";
      runId: string;
      approvalId: string;
      approved: boolean;
      reason: string | null;
    }
  | {
      type: "question.requested";
      runId: string;
      questionId: string;
      questions: UserQuestionItem[];
    }
  | {
      type: "question.answered";
      runId: string;
      questionId: string;
      answers: UserQuestionAnswer[];
    }
  | { type: "question.skipped"; runId: string; questionId: string }
  | { type: "question.expired"; runId: string; questionId: string; reason: string }
  | {
      type: "subagent.spawned";
      runId: string;
      childThreadId: string;
      label: string;
      task: string;
    }
  | { type: "plan.updated"; runId: string; todos: TodoItem[] }
  | { type: "message.delta"; runId: string; delta: string }
  | {
      type: "tool.started";
      runId: string;
      callId: string;
      name: string;
      arguments: unknown;
      deviceId?: string;
    }
  | {
      type: "tool.finished";
      runId: string;
      callId: string;
      name: string;
      ok: boolean;
      resultPreview: string;
      durationMs: number;
      deviceId?: string;
    }
  | { type: "run.completed"; runId: string; messageId: string; usage: TokenUsage | null }
  | { type: "run.failed"; runId: string; error: string }
  | { type: "run.cancelled"; runId: string; reason?: string };

export type RunEventType = RunEvent["type"];

export const TERMINAL_EVENT_TYPES: readonly RunEventType[] = [
  "run.completed",
  "run.failed",
  "run.cancelled",
];

/* ------------------------------------------------------------------ */
/*  Admin API payloads                                                 */
/* ------------------------------------------------------------------ */

export interface BootstrapDto {
  user: UserDto;
  users: UserDto[];
  models: ModelDto[];
  /** 当前用户可用的设备（含隐式的本机设备）。 */
  devices: DeviceDto[];
  workspaces: WorkspaceDto[];
  conversations: ConversationDto[];
  engineOnline: boolean;
}

export interface SendMessageResponse {
  runId: string;
  status: RunStatus;
  conversation: ConversationDto;
}

/** v6：绑定到某个会话的定时任务（到点在该会话里发一条消息并起一个 run）。 */
export interface ScheduledTaskDto {
  id: string;
  threadId: string;
  title: string;
  prompt: string;
  /** 5 段 cron：分 时 日 月 周 */
  cron: string;
  timezone: string;
  enabled: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastRunId: string | null;
  createdAt: string;
}

export interface HttpLogDto {
  id: number;
  kind: string;
  runId: string | null;
  threadId: string | null;
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  requestBody: string | null;
  responseStatus: number | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
  durationMs: number | null;
  truncated: boolean;
  error: string | null;
  createdAt: string;
}

export interface HttpLogsResponse {
  logs: HttpLogDto[];
}

export interface HealthDto {
  status: "ok";
  engine: "up" | "down";
}

export interface ErrorBody {
  error: {
    code: string;
    message: string;
  };
}

/* ------------------------------------------------------------------ */
/*  Device bus：引擎 ↔ 网关 ↔ Runner 的跨节点消息（经 Redis 中转）        */
/* ------------------------------------------------------------------ */

/** 引擎 → 网关：请在指定设备上执行一个工具。 */
export interface DeviceInvokeRequest {
  type: "invoke";
  requestId: string;
  deviceId: string;
  tool: string;
  args: Record<string, unknown>;
  /** 该设备上本次调用的工作目录（会话里这台设备对应的工作区路径）。 */
  cwd: string;
  timeoutMs: number;
  runId: string;
  threadId: string;
  /** 结果回传到哪个频道（引擎实例自己的收件箱）。 */
  replyTo: string;
}

/** 引擎 → 网关：取消尚未完成的调用。 */
export interface DeviceCancelRequest {
  type: "cancel";
  requestId: string;
}

/** 网关 → Runner 的执行指令（不含路由信息）。 */
export interface RunnerInvokeMessage {
  type: "invoke";
  requestId: string;
  tool: string;
  args: Record<string, unknown>;
  cwd: string;
  timeoutMs: number;
  runId: string;
  threadId: string;
}

export type DeviceBusRequest = DeviceInvokeRequest | DeviceCancelRequest;

/** Runner 执行结果，经网关原样回传给引擎。 */
export interface DeviceInvokeResult {
  requestId: string;
  ok: boolean;
  content: string;
  durationMs: number;
}

export const DEVICE_BUS = {
  /** Redis key：deviceId → 持有该设备连接的网关实例 id（带 TTL，由网关心跳续期）。 */
  routeKey: (deviceId: string) => `device:route:${deviceId}`,
  /** Redis channel：某个网关实例的收件箱。 */
  gatewayInbox: (gatewayId: string) => `gw:inbox:${gatewayId}`,
  /** Redis channel：某个引擎实例的收件箱。 */
  engineInbox: (engineId: string) => `engine:inbox:${engineId}`,
} as const;

/** Id of the implicit "engine host" device every user gets. */
export function localDeviceId(userId: string): string {
  return `dev_local:${userId}`;
}
export * from "./device-token.ts";
