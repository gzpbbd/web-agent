import { z } from "zod";

/* ------------------------------------------------------------------ */
/*  Request schemas                                                    */
/* ------------------------------------------------------------------ */

export const MAX_MESSAGE_CHARS = 20_000;

// 创建工作区只需要输入一个已存在的本机目录路径；名称取文件夹名，之后可在侧栏修改。
export const createWorkspaceSchema = z.object({
  path: z
    .string()
    .trim()
    .min(1, "请输入工作区路径")
    .max(500, "目录路径过长"),
});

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
});

export const sendMessageSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, "消息不能为空")
    .max(MAX_MESSAGE_CHARS, `消息最多 ${MAX_MESSAGE_CHARS} 个字符`),
  modelId: z.string().min(1, "请选择模型"),
});

export const workspaceSnapshotSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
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
  content: z
    .string()
    .trim()
    .min(1, "消息不能为空")
    .max(MAX_MESSAGE_CHARS, `消息最多 ${MAX_MESSAGE_CHARS} 个字符`),
  model: modelConfigSchema,
});

export type CreateWorkspaceInput = z.infer<typeof createWorkspaceSchema>;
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
  createdAt: string;
}

export interface ModelDto {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  contextWindow: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceDto {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationDto {
  id: string;
  title: string;
  workspaceId: string;
  workspaceName: string;
  workspacePath: string;
  modelId: string;
  createdAt: string;
  updatedAt: string;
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
}

export interface AssistantMeta {
  model?: string;
  steps?: number;
  tools?: ToolTrace[];
  interrupted?: boolean;
}

export type MessageRole = "user" | "assistant";

export interface MessageDto {
  id: string;
  /** Global insertion order; used by context compaction to skip summarized history. */
  ordinal: number;
  role: MessageRole;
  content: string;
  runId: string | null;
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
    }
  | { type: "message.delta"; runId: string; delta: string }
  | {
      type: "tool.started";
      runId: string;
      callId: string;
      name: string;
      arguments: unknown;
    }
  | {
      type: "tool.finished";
      runId: string;
      callId: string;
      name: string;
      ok: boolean;
      resultPreview: string;
      durationMs: number;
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
  workspaces: WorkspaceDto[];
  conversations: ConversationDto[];
  engineOnline: boolean;
}

export interface SendMessageResponse {
  runId: string;
  status: RunStatus;
  conversation: ConversationDto;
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
