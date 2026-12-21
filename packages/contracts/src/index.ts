import { z } from "zod";

/* ------------------------------------------------------------------ */
/*  Request schemas                                                    */
/* ------------------------------------------------------------------ */

export const MAX_MESSAGE_CHARS = 20_000;

export const createConversationSchema = z.object({
  agentId: z.string().min(1).optional(),
});

export const updateConversationSchema = z.object({
  title: z.string().trim().min(1, "标题不能为空").max(80, "标题最多 80 个字符"),
});

export const sendMessageSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, "消息不能为空")
    .max(MAX_MESSAGE_CHARS, `消息最多 ${MAX_MESSAGE_CHARS} 个字符`),
});

export const agentSnapshotSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  systemPrompt: z.string(),
});

export const createThreadSchema = z.object({
  id: z.string().uuid(),
  agent: agentSnapshotSchema,
});

export const createRunSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, "消息不能为空")
    .max(MAX_MESSAGE_CHARS, `消息最多 ${MAX_MESSAGE_CHARS} 个字符`),
});

export const registerDeviceSchema = z.object({
  name: z.string().trim().min(1).max(80),
  platform: z.string().trim().min(1).max(40),
  capabilities: z.array(z.string()).default([]),
});

export const heartbeatSchema = z.object({
  status: z.enum(["online", "offline"]).default("online"),
});

export type CreateConversationInput = z.infer<typeof createConversationSchema>;
export type UpdateConversationInput = z.infer<typeof updateConversationSchema>;
export type SendMessageInput = z.infer<typeof sendMessageSchema>;
export type AgentSnapshot = z.infer<typeof agentSnapshotSchema>;
export type CreateThreadInput = z.infer<typeof createThreadSchema>;
export type CreateRunInput = z.infer<typeof createRunSchema>;
export type RegisterDeviceInput = z.infer<typeof registerDeviceSchema>;

/* ------------------------------------------------------------------ */
/*  DTOs                                                               */
/* ------------------------------------------------------------------ */

export interface UserDto {
  id: string;
  displayName: string;
  createdAt: string;
}

export interface AgentDto {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  model: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationDto {
  id: string;
  title: string;
  agentId: string;
  agentName: string;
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
  provider?: string;
  demoMode?: boolean;
  steps?: number;
  tools?: ToolTrace[];
  interrupted?: boolean;
}

export type MessageRole = "user" | "assistant";

export interface MessageDto {
  id: string;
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

export interface DeviceDto {
  id: string;
  name: string;
  platform: string;
  capabilities: string[];
  status: "online" | "offline";
  lastSeenAt: string;
  registeredAt: string;
}

/* ------------------------------------------------------------------ */
/*  SSE events (default EventSource "message" events)                  */
/* ------------------------------------------------------------------ */

export type RunEvent =
  | { type: "run.started"; runId: string; model: string; demoMode: boolean }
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

export interface EngineInfo {
  provider: string;
  model: string;
  label: string;
  demoMode: boolean;
  maxSteps: number;
  features: string[];
}

export interface BootstrapDto {
  user: UserDto;
  agent: AgentDto;
  conversations: ConversationDto[];
  engine: { online: boolean; info: EngineInfo | null };
  workspace: { name: string };
}

export interface SendMessageResponse {
  runId: string;
  status: RunStatus;
  conversation: ConversationDto;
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
