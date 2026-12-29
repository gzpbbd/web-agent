import { randomUUID } from "node:crypto";
import type {
  ActiveRunDto,
  AssistantMeta,
  ApprovalStatus,
  AttachmentDto,
  HttpLogDto,
  EngineModelConfig,
  MessageDto,
  PermissionMode,
  RunDto,
  RunEvent,
  RunStatus,
  ThreadMessagesDto,
  TodoItem,
  TokenUsage,
  ToolTrace,
  UserQuestionAnswer,
  UserQuestionItem,
  UserQuestionStatus,
  WorkspaceSnapshot,
} from "@web-agent/contracts";
import type { DbClient, DbPool } from "@web-agent/database";

/**
 * Terminal runs keep the model snapshot (id / name / baseUrl / model) for
 * debugging and reproduction, but never the credential. Redacting in the same
 * UPDATE as the status change keeps the two from diverging.
 */
const REDACTED_MODEL_CONFIG = `jsonb_set(model_config, '{apiKey}', '""'::jsonb)`;

class StoreError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "StoreError";
  }
}

export class ThreadBusyError extends Error {
  constructor() {
    super("该会话还有正在进行的回复");
    this.name = "ThreadBusyError";
  }
}

export class ThreadNotFoundError extends Error {
  constructor() {
    super("会话不存在");
    this.name = "ThreadNotFoundError";
  }
}

export class RunNotFoundError extends StoreError {
  constructor() {
    super("RUN_NOT_FOUND", "运行不存在");
  }
}

export class AttachmentNotAvailableError extends Error {
  constructor() {
    super("附件不存在、已被使用或不属于当前会话");
    this.name = "AttachmentNotAvailableError";
  }
}

export class ForkBoundaryError extends Error {
  constructor() {
    super("分叉点之前没有可用的消息");
    this.name = "ForkBoundaryError";
  }
}

export interface ScheduledTaskRecord {
  id: string;
  threadId: string;
  title: string;
  prompt: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastRunId: string | null;
  modelConfig: EngineModelConfig;
  permissionMode: PermissionMode;
  createdAt: string;
}

interface ScheduledTaskRow {
  id: string;
  thread_id: string;
  title: string;
  prompt: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  next_run_at: Date;
  last_run_at: Date | null;
  last_run_id: string | null;
  model_config: EngineModelConfig;
  permission_mode: PermissionMode;
  created_at: Date;
}

function toScheduledTaskRecord(row: ScheduledTaskRow): ScheduledTaskRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    title: row.title,
    prompt: row.prompt,
    cron: row.cron,
    timezone: row.timezone,
    enabled: row.enabled,
    nextRunAt: iso(row.next_run_at),
    lastRunAt: row.last_run_at ? iso(row.last_run_at) : null,
    lastRunId: row.last_run_id,
    modelConfig: row.model_config,
    permissionMode: row.permission_mode,
    createdAt: iso(row.created_at),
  };
}

export interface ThreadRecord {
  id: string;
  workspaceId: string;
  workspaceName: string;
  workspacePath: string;
  compactionSummary: string | null;
  compactedThroughOrdinal: number;
  compactionFailures: number;
  plan: TodoItem[] | null;
  parentThreadId: string | null;
  agentLabel: string | null;
  hidden: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DeviceRecord {
  id: string;
  userId: string;
  name: string;
  kind: "local" | "runner";
  /** v9：private 只有主人可用；public 是管理员注册的公开 runner，所有用户可用。 */
  visibility: "private" | "public";
  platform: string | null;
  defaultPath: string | null;
  revokedAt: string | null;
  lastSeenAt: string | null;
  createdAt: string;
}

/** One device mounted into a thread, with the directory tools run in there. */
export interface ThreadDeviceRecord {
  threadId: string;
  deviceId: string;
  deviceName: string;
  devicePlatform: string | null;
  /** true = engine host itself (executed in-process); false = via Runner. */
  deviceLocal: boolean;
  /** 设备已被吊销/查不到：展示为「已删除的设备」，只能从会话移除。 */
  deviceRevoked: boolean;
  workspaceId: string;
  workspaceName: string;
  workspacePath: string;
  isPrimary: boolean;
}

export interface RunRecord {
  id: string;
  threadId: string;
  status: RunStatus;
  error: string | null;
  usage: TokenUsage | null;
  modelConfig: EngineModelConfig;
  permissionMode: PermissionMode;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

interface ThreadRow {
  id: string;
  workspace_id: string;
  workspace_name: string;
  workspace_path: string;
  compaction_summary: string | null;
  compacted_through_ordinal: string | number;
  compaction_failures: number;
  plan: TodoItem[] | null;
  parent_thread_id: string | null;
  agent_label: string | null;
  hidden: boolean;
  created_at: Date;
  updated_at: Date;
}

interface DeviceRow {
  id: string;
  user_id: string;
  name: string;
  kind: "local" | "runner";
  visibility: "private" | "public";
  platform: string | null;
  default_path: string | null;
  revoked_at: Date | null;
  last_seen_at: Date | null;
  created_at: Date;
}

interface ThreadDeviceRow {
  thread_id: string;
  device_id: string;
  device_name: string | null;
  device_platform: string | null;
  device_kind: "local" | "runner" | null;
  device_revoked: boolean | null;
  workspace_id: string;
  workspace_name: string;
  workspace_path: string;
  is_primary: boolean;
}

interface RunRow {
  id: string;
  thread_id: string;
  status: RunStatus;
  error: string | null;
  usage: TokenUsage | null;
  model_config: EngineModelConfig;
  permission_mode: PermissionMode;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

interface MessageRow {
  id: string;
  ordinal: string;
  role: "user" | "assistant" | "tool";
  content: string;
  run_id: string | null;
  tool_calls: Array<{ id: string; name: string; arguments: string }> | null;
  tool_call_id: string | null;
  name: string | null;
  usage: TokenUsage | null;
  meta: AssistantMeta | null;
  created_at: Date;
}

export interface MemoryRecord {
  id: string;
  workspaceId: string;
  content: string;
  sourceRunId: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

export interface ApprovalRecord {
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

export interface UserQuestionRecord {
  id: string;
  runId: string;
  threadId: string;
  questions: UserQuestionItem[];
  answers: UserQuestionAnswer[] | null;
  status: UserQuestionStatus;
  reason: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface AuditLogRecord {
  id: number;
  runId: string | null;
  threadId: string | null;
  actor: string;
  action: string;
  toolName: string | null;
  args: Record<string, unknown> | null;
  decision: string;
  reason: string | null;
  createdAt: string;
}

interface MemoryRow {
  id: string;
  workspace_id: string;
  content: string;
  source_run_id: string | null;
  created_at: Date;
  updated_at: Date;
  last_used_at: Date | null;
}

interface ApprovalRow {
  id: string;
  run_id: string;
  thread_id: string;
  tool_name: string;
  args: Record<string, unknown>;
  risk: string;
  status: ApprovalStatus;
  reason: string | null;
  created_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
}

interface UserQuestionRow {
  id: string;
  run_id: string;
  thread_id: string;
  questions: UserQuestionItem[];
  answers: UserQuestionAnswer[] | null;
  status: UserQuestionStatus;
  reason: string | null;
  created_at: Date;
  answered_at: Date | null;
}

interface AuditLogRow {
  id: string;
  run_id: string | null;
  thread_id: string | null;
  actor: string;
  action: string;
  tool_name: string | null;
  args: Record<string, unknown> | null;
  decision: string;
  reason: string | null;
  created_at: Date;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value ? iso(value) : null;
}

function toThreadRecord(row: ThreadRow): ThreadRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    workspacePath: row.workspace_path,
    compactionSummary: row.compaction_summary ?? null,
    compactedThroughOrdinal: Number(row.compacted_through_ordinal ?? 0),
    compactionFailures: Number(row.compaction_failures ?? 0),
    plan: Array.isArray(row.plan) ? (row.plan as TodoItem[]) : null,
    parentThreadId: row.parent_thread_id ?? null,
    agentLabel: row.agent_label ?? null,
    hidden: Boolean(row.hidden),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export { localDeviceId } from "@web-agent/contracts";
import { localDeviceId } from "@web-agent/contracts";

function toDeviceRecord(row: DeviceRow): DeviceRecord {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    kind: row.kind,
    visibility: row.visibility === "public" ? "public" : "private",
    platform: row.platform,
    defaultPath: row.default_path,
    revokedAt: isoOrNull(row.revoked_at),
    lastSeenAt: isoOrNull(row.last_seen_at),
    createdAt: iso(row.created_at),
  };
}

function toThreadDeviceRecord(row: ThreadDeviceRow): ThreadDeviceRecord {
  return {
    threadId: row.thread_id,
    deviceId: row.device_id,
    deviceName: row.device_name ?? "已删除的设备",
    devicePlatform: row.device_platform,
    deviceLocal: row.device_kind === "local",
    deviceRevoked: Boolean(row.device_revoked),
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    workspacePath: row.workspace_path,
    isPrimary: row.is_primary,
  };
}

function toRunRecord(row: RunRow): RunRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    status: row.status,
    error: row.error,
    usage: row.usage,
    modelConfig: row.model_config,
    permissionMode: row.permission_mode,
    createdAt: iso(row.created_at),
    startedAt: isoOrNull(row.started_at),
    finishedAt: isoOrNull(row.finished_at),
  };
}

/** Public shape: never includes model_config.apiKey. */
export function toRunDto(row: RunRow): RunDto {
  return {
    id: row.id,
    threadId: row.thread_id,
    status: row.status,
    error: row.error,
    usage: row.usage,
    permissionMode: row.permission_mode,
    createdAt: iso(row.created_at),
    startedAt: isoOrNull(row.started_at),
    finishedAt: isoOrNull(row.finished_at),
  };
}

function toMessageDto(row: MessageRow): MessageDto {
  return {
    id: row.id,
    ordinal: Number(row.ordinal),
    role: row.role,
    content: row.content,
    runId: row.run_id,
    toolCalls: row.tool_calls ?? undefined,
    toolCallId: row.tool_call_id ?? null,
    name: row.name ?? null,
    createdAt: iso(row.created_at),
    usage: row.usage,
    meta: row.meta,
  };
}

function toMemoryRecord(row: MemoryRow): MemoryRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    content: row.content,
    sourceRunId: row.source_run_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    lastUsedAt: isoOrNull(row.last_used_at),
  };
}

interface HttpLogRow {
  id: string;
  kind: string;
  run_id: string | null;
  thread_id: string | null;
  method: string;
  url: string;
  request_headers: Record<string, string>;
  request_body: string | null;
  response_status: number | null;
  response_headers: Record<string, string> | null;
  response_body: string | null;
  duration_ms: number | null;
  truncated: boolean;
  error: string | null;
  created_at: Date;
}

function toHttpLogDto(row: HttpLogRow): HttpLogDto {
  return {
    id: Number(row.id),
    kind: row.kind,
    runId: row.run_id,
    threadId: row.thread_id,
    method: row.method,
    url: row.url,
    requestHeaders: row.request_headers,
    requestBody: row.request_body,
    responseStatus: row.response_status,
    responseHeaders: row.response_headers,
    responseBody: row.response_body,
    durationMs: row.duration_ms,
    truncated: row.truncated,
    error: row.error,
    createdAt: iso(row.created_at),
  };
}

function toApprovalRecord(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    runId: row.run_id,
    threadId: row.thread_id,
    toolName: row.tool_name,
    args: row.args,
    risk: row.risk,
    status: row.status,
    reason: row.reason,
    createdAt: iso(row.created_at),
    decidedAt: isoOrNull(row.decided_at),
    decidedBy: row.decided_by,
  };
}

function toUserQuestionRecord(row: UserQuestionRow): UserQuestionRecord {
  return {
    id: row.id,
    runId: row.run_id,
    threadId: row.thread_id,
    questions: Array.isArray(row.questions) ? row.questions : [],
    answers: row.answers ?? null,
    status: row.status,
    reason: row.reason ?? null,
    createdAt: iso(row.created_at),
    answeredAt: isoOrNull(row.answered_at),
  };
}

function toAuditLogRecord(row: AuditLogRow): AuditLogRecord {
  return {
    id: Number(row.id),
    runId: row.run_id,
    threadId: row.thread_id,
    actor: row.actor,
    action: row.action,
    toolName: row.tool_name,
    args: row.args,
    decision: row.decision,
    reason: row.reason,
    createdAt: iso(row.created_at),
  };
}

function pgError(error: unknown): { code?: string; constraint?: string } {
  if (typeof error === "object" && error !== null) {
    return error as { code?: string; constraint?: string };
  }
  return {};
}

export interface NewAssistantMessage {
  threadId: string;
  content: string;
  usage: TokenUsage | null;
  meta: AssistantMeta | null;
}

/** RunEvent without the runId field (which is already the events table key). */
export type RunEventPayload = RunEvent extends infer E
  ? E extends { runId: string }
    ? Omit<E, "runId">
    : never
  : never;

/**
 * PostgreSQL persistence for the engine.
 * Only engine_* tables are touched here; model configs / workspaces / ownership
 * are owned by the admin service.
 */
export class EngineStore {
  constructor(private readonly pool: DbPool) {}

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  /* ------------------------------ threads --------------------------- */

  async createThread(
    id: string,
    workspace: WorkspaceSnapshot,
    options: { parentThreadId?: string | null; agentLabel?: string | null; hidden?: boolean } = {},
  ): Promise<ThreadRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<ThreadRow>(
        `INSERT INTO engine_threads
           (id, workspace_id, workspace_name, workspace_path, parent_thread_id, agent_label, hidden)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          id,
          workspace.id,
          workspace.name,
          workspace.path,
          options.parentThreadId ?? null,
          options.agentLabel ?? null,
          options.hidden ?? false,
        ],
      );
      // The primary workspace is also the first mounted device of the thread.
      await client.query(
        `INSERT INTO engine_thread_devices (thread_id, device_id, workspace_id, workspace_name, workspace_path, is_primary)
         VALUES ($1, $2, $3, $4, $5, true)`,
        [id, workspace.deviceId, workspace.id, workspace.name, workspace.path],
      );
      await client.query("COMMIT");
      return toThreadRecord(result.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async getThread(id: string): Promise<ThreadRecord | null> {
    const result = await this.pool.query<ThreadRow>(
      "SELECT * FROM engine_threads WHERE id = $1",
      [id],
    );
    return result.rows[0] ? toThreadRecord(result.rows[0]) : null;
  }

  async deleteThread(id: string): Promise<boolean> {
    const result = await this.pool.query("DELETE FROM engine_threads WHERE id = $1", [id]);
    return (result.rowCount ?? 0) > 0;
  }

  async listThreadDevices(threadId: string): Promise<ThreadDeviceRecord[]> {
    const result = await this.pool.query<ThreadDeviceRow>(
      `SELECT td.*, d.name AS device_name, d.platform AS device_platform, d.kind AS device_kind,
              (d.id IS NULL OR d.revoked_at IS NOT NULL) AS device_revoked
       FROM engine_thread_devices td
       LEFT JOIN engine_devices d ON d.id = td.device_id
       WHERE td.thread_id = $1
       ORDER BY td.is_primary DESC, td.added_at ASC`,
      [threadId],
    );
    return result.rows.map(toThreadDeviceRecord);
  }

  /** Non-primary mounted workspaces for many threads at once (sidebar badges). */
  async listExtraThreadDevices(threadIds: string[]): Promise<ThreadDeviceRecord[]> {
    if (threadIds.length === 0) return [];
    const result = await this.pool.query<ThreadDeviceRow>(
      `SELECT td.*, d.name AS device_name, d.platform AS device_platform, d.kind AS device_kind,
              (d.id IS NULL OR d.revoked_at IS NOT NULL) AS device_revoked
       FROM engine_thread_devices td
       LEFT JOIN engine_devices d ON d.id = td.device_id
       WHERE td.thread_id = ANY($1::text[]) AND td.is_primary = false
       ORDER BY td.added_at ASC`,
      [threadIds],
    );
    return result.rows.map(toThreadDeviceRecord);
  }

  /** Removes a non-primary mounted device/workspace from a thread. */
  async deleteThreadDevice(threadId: string, deviceId: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM engine_thread_devices
       WHERE thread_id = $1 AND device_id = $2 AND is_primary = false`,
      [threadId, deviceId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async addThreadDevice(input: ThreadDeviceRecord): Promise<ThreadDeviceRecord> {
    const result = await this.pool.query<ThreadDeviceRow>(
      `INSERT INTO engine_thread_devices (thread_id, device_id, workspace_id, workspace_name, workspace_path, is_primary)
       VALUES ($1, $2, $3, $4, $5, false)
       RETURNING *`,
      [input.threadId, input.deviceId, input.workspaceId, input.workspaceName, input.workspacePath],
    );
    return toThreadDeviceRecord(result.rows[0]!);
  }

  /* ------------------------------ devices --------------------------- */

  /** Each user gets an implicit "this machine" device; no Runner needed. */
  async ensureLocalDevice(userId: string): Promise<DeviceRecord> {
    const id = localDeviceId(userId);
    await this.pool.query(
      `INSERT INTO engine_devices (id, user_id, name, kind, platform)
       VALUES ($1, $2, '本机（引擎所在电脑）', 'local', $3)
       ON CONFLICT (id) DO NOTHING`,
      [id, userId, process.platform],
    );
    const result = await this.pool.query<DeviceRow>(
      "SELECT * FROM engine_devices WHERE id = $1",
      [id],
    );
    return toDeviceRecord(result.rows[0]!);
  }

  async createDevice(input: {
    id: string;
    userId: string;
    name: string;
    kind: "local" | "runner";
    visibility?: "private" | "public";
  }): Promise<DeviceRecord> {
    const result = await this.pool.query<DeviceRow>(
      `INSERT INTO engine_devices (id, user_id, name, kind, visibility)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [input.id, input.userId, input.name, input.kind, input.visibility ?? "private"],
    );
    return toDeviceRecord(result.rows[0]!);
  }

  /**
   * 列出用户可见的设备：自己的（含本机设备，若启用）+ 所有公开 runner。
   * 公开设备 owned=false（除非就是自己注册的）。
   */
  async listDevices(userId: string, includeLocal = true): Promise<DeviceRecord[]> {
    if (includeLocal) await this.ensureLocalDevice(userId);
    const result = await this.pool.query<DeviceRow>(
      `SELECT * FROM engine_devices
       WHERE revoked_at IS NULL AND (user_id = $1 OR visibility = 'public')
       ORDER BY (user_id = $1) DESC, kind = 'local' DESC, created_at ASC`,
      [userId],
    );
    return result.rows.map(toDeviceRecord);
  }

  async getDevice(id: string): Promise<DeviceRecord | null> {
    const result = await this.pool.query<DeviceRow>(
      "SELECT * FROM engine_devices WHERE id = $1 AND revoked_at IS NULL",
      [id],
    );
    return result.rows[0] ? toDeviceRecord(result.rows[0]) : null;
  }

  /** Same lookup scoped to the owner; used before re-issuing a device token. */
  async getOwnedDevice(id: string, userId: string): Promise<DeviceRecord | null> {
    const result = await this.pool.query<DeviceRow>(
      "SELECT * FROM engine_devices WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
      [id, userId],
    );
    return result.rows[0] ? toDeviceRecord(result.rows[0]) : null;
  }

  /** v10: rename an owned runner device. */
  async renameDevice(id: string, userId: string, name: string): Promise<DeviceRecord | null> {
    const result = await this.pool.query<DeviceRow>(
      `UPDATE engine_devices SET name = $3
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
       RETURNING *`,
      [id, userId, name],
    );
    return result.rows[0] ? toDeviceRecord(result.rows[0]) : null;
  }

  /** Revoking the built-in local device is not allowed. */
  async revokeDevice(id: string, userId: string): Promise<DeviceRecord | null> {
    const result = await this.pool.query<DeviceRow>(
      `UPDATE engine_devices SET revoked_at = now()
       WHERE id = $1 AND user_id = $2 AND kind = 'runner' AND revoked_at IS NULL
       RETURNING *`,
      [id, userId],
    );
    return result.rows[0] ? toDeviceRecord(result.rows[0]) : null;
  }

  /* ----------------------------- messages --------------------------- */

  async listThreadMessages(threadId: string): Promise<ThreadMessagesDto | null> {
    const thread = await this.getThread(threadId);
    if (!thread) return null;
    const [messages, activeRun] = await Promise.all([
      // The transcript keeps assistant steps (text + tool calls) in ordinal
      // order so the UI can render text → tools → text → tools … in sequence.
      this.listMessages(threadId, { includeAssistantSteps: true }),
      this.findActiveRun(threadId),
    ]);
    return {
      messages,
      activeRun: activeRun ? { id: activeRun.id, status: activeRun.status } : null,
      plan: thread.plan,
    };
  }

  /** Persists the todo/plan list shown to the model and in the plan panel. */
  async updateThreadPlan(threadId: string, todos: TodoItem[]): Promise<void> {
    await this.pool.query(
      `UPDATE engine_threads
       SET plan = $2::jsonb, updated_at = now()
       WHERE id = $1`,
      [threadId, JSON.stringify(todos)],
    );
  }

  async listMessages(
    threadId: string,
    options: { includeToolSteps?: boolean; includeAssistantSteps?: boolean } = {},
  ): Promise<MessageDto[]> {
    const includeToolSteps = options.includeToolSteps ?? false;
    const includeAssistantSteps = options.includeAssistantSteps ?? false;
    const filter = includeToolSteps
      ? ""
      : includeAssistantSteps
        ? "AND role <> 'tool'"
        : "AND (role = 'user' OR (role = 'assistant' AND tool_calls IS NULL))";
    const result = await this.pool.query<MessageRow>(
      `SELECT id, ordinal, role, content, run_id, tool_calls, tool_call_id, name,
              usage, meta, created_at
       FROM engine_messages
       WHERE thread_id = $1
         ${filter}
       ORDER BY ordinal ASC`,
      [threadId],
    );
    return result.rows.map(toMessageDto);
  }

  /** Persists an intermediate assistant step: its narration text + tool calls. */
  async saveAssistantStep(input: {
    threadId: string;
    runId: string;
    text: string;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
    reasoning?: string;
  }): Promise<string> {
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO engine_messages (id, thread_id, role, content, run_id, tool_calls, meta)
       VALUES ($1, $2, 'assistant', $3, $4, $5::jsonb,
               CASE WHEN $6::text IS NULL THEN NULL
                    ELSE jsonb_build_object('reasoning', $6::text) END)`,
      [
        id,
        input.threadId,
        input.text,
        input.runId,
        JSON.stringify(input.toolCalls),
        input.reasoning ?? null,
      ],
    );
    return id;
  }

  /** Attaches the step's tool traces to its message so each step is self-contained. */
  async saveAssistantStepTraces(stepId: string, tools: ToolTrace[]): Promise<void> {
    await this.pool.query(
      `UPDATE engine_messages
       SET meta = COALESCE(meta, '{}'::jsonb) || jsonb_build_object('tools', $2::jsonb)
       WHERE id = $1`,
      [stepId, JSON.stringify(tools)],
    );
  }

  /** Persists one tool result, linked to its tool_call id. */
  async saveToolResult(input: {
    threadId: string;
    runId: string;
    toolCallId: string;
    name: string;
    content: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO engine_messages
         (id, thread_id, role, content, run_id, tool_call_id, name)
       VALUES ($1, $2, 'tool', $3, $4, $5, $6)`,
      [randomUUID(), input.threadId, input.content, input.runId, input.toolCallId, input.name],
    );
  }

  /** Stores a full oversized tool output and returns its id. */
  async saveToolOutput(input: {
    runId: string;
    threadId: string;
    toolName: string;
    content: string;
  }): Promise<string> {
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO engine_tool_outputs (id, run_id, thread_id, tool_name, content)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, input.runId, input.threadId, input.toolName, input.content],
    );
    return id;
  }

  async readToolOutput(
    id: string,
    threadId: string,
  ): Promise<{ toolName: string; content: string; createdAt: string } | null> {
    const result = await this.pool.query<{
      tool_name: string;
      content: string;
      created_at: Date;
    }>(
      `SELECT tool_name, content, created_at
       FROM engine_tool_outputs
       WHERE id = $1 AND thread_id = $2`,
      [id, threadId],
    );
    const row = result.rows[0];
    return row
      ? { toolName: row.tool_name, content: row.content, createdAt: iso(row.created_at) }
      : null;
  }

  /** Persists a compaction checkpoint: the summary and the last ordinal it covers. */
  async updateThreadCompaction(
    threadId: string,
    summary: string,
    throughOrdinal: number,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE engine_threads
       SET compaction_summary = $2,
           compacted_through_ordinal = $3,
           compaction_failures = 0,
           updated_at = now()
       WHERE id = $1`,
      [threadId, summary, throughOrdinal],
    );
  }

  /** Records one failed summarization attempt for the circuit breaker. */
  async incrementThreadCompactionFailures(threadId: string): Promise<number> {
    const result = await this.pool.query<{ compaction_failures: number }>(
      `UPDATE engine_threads
       SET compaction_failures = compaction_failures + 1,
           updated_at = now()
       WHERE id = $1
       RETURNING compaction_failures`,
      [threadId],
    );
    return Number(result.rows[0]?.compaction_failures ?? 0);
  }

  /** Refreshes the run lease; returns false when the run is no longer running. */
  async heartbeatRun(runId: string, leaseSeconds: number): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE engine_runs
       SET heartbeat_at = now(),
           lease_expires_at = now() + ($2::int * interval '1 second')
       WHERE id = $1 AND status = 'running'`,
      [runId, leaseSeconds],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Marks running runs whose lease expired as failed and appends their
   * terminal events. Safe to call concurrently: rows are locked with
   * SKIP LOCKED, so multiple engine instances never reap the same run.
   */
  async reapExpiredRuns(error: string): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const stale = await client.query<{ id: string }>(
        `SELECT id FROM engine_runs
         WHERE status = 'running'
           AND (lease_expires_at IS NULL OR lease_expires_at < now())
         FOR UPDATE SKIP LOCKED`,
      );
      if (stale.rows.length === 0) {
        await client.query("COMMIT");
        return 0;
      }
      const ids = stale.rows.map((row) => row.id);
      await client.query(
        `UPDATE engine_runs
         SET status = 'failed',
             error = $2,
             finished_at = now(),
             model_config = ${REDACTED_MODEL_CONFIG}
         WHERE id = ANY($1::text[])`,
        [ids, error],
      );
      for (const id of ids) {
        await client.query(
          `INSERT INTO engine_events (run_id, type, data)
           VALUES ($1, 'run.failed', $2::jsonb)`,
          [id, JSON.stringify({ error })],
        );
      }
      await client.query("COMMIT");
      return ids.length;
    } catch (error_) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error_;
    } finally {
      client.release();
    }
  }

  private async insertAssistantMessage(
    client: DbClient,
    input: NewAssistantMessage,
    runId: string,
  ): Promise<string> {
    const id = randomUUID();
    await client.query(
      `INSERT INTO engine_messages (id, thread_id, role, content, run_id, usage, meta)
       VALUES ($1, $2, 'assistant', $3, $4, $5, $6)`,
      [id, input.threadId, input.content, runId, input.usage, input.meta],
    );
    return id;
  }

  /* ------------------------------- runs ----------------------------- */

  /**
   * Creates the queued run (with its model snapshot) and the user message
   * atomically. The partial unique index allows one active run per thread.
   */
  async createRunWithUserMessage(
    threadId: string,
    content: string,
    modelConfig: EngineModelConfig,
    permissionMode: PermissionMode = "auto",
    attachmentIds: string[] = [],
  ): Promise<{ run: RunRecord; userMessageId: string }> {
    const runId = randomUUID();
    const userMessageId = randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const thread = await client.query<{ id: string }>(
        "SELECT id FROM engine_threads WHERE id = $1 FOR UPDATE",
        [threadId],
      );
      if ((thread.rowCount ?? 0) === 0) throw new ThreadNotFoundError();

      const runResult = await client.query<RunRow>(
        `INSERT INTO engine_runs (id, thread_id, status, model_config, permission_mode)
         VALUES ($1, $2, 'queued', $3::jsonb, $4)
         RETURNING *`,
        [runId, threadId, JSON.stringify(modelConfig), permissionMode],
      );
      // Attachments are consumed by the run that first mentions them: the
      // path list is appended to the user message so it stays in context.
      let finalContent = content;
      if (attachmentIds.length > 0) {
        const uniqueIds = [...new Set(attachmentIds)];
        const attached = await client.query<{ filename: string; path: string }>(
          `UPDATE engine_attachments
           SET run_id = $2
           WHERE thread_id = $1 AND run_id IS NULL AND id = ANY($3::text[])
           RETURNING filename, path`,
          [threadId, runId, uniqueIds],
        );
        if ((attached.rowCount ?? 0) !== uniqueIds.length) {
          throw new AttachmentNotAvailableError();
        }
        finalContent += `\n\n[附件]\n${attached.rows
          .map((row) => `- ${row.filename}（工作区路径：${row.path}）`)
          .join("\n")}`;
      }
      await client.query(
        `INSERT INTO engine_messages (id, thread_id, role, content, run_id)
         VALUES ($1, $2, 'user', $3, $4)`,
        [userMessageId, threadId, finalContent, runId],
      );
      await client.query(
        "UPDATE engine_threads SET updated_at = now() WHERE id = $1",
        [threadId],
      );
      await client.query("COMMIT");
      return { run: toRunRecord(runResult.rows[0]!), userMessageId };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const { code, constraint } = pgError(error);
      if (code === "23505" && constraint === "engine_runs_one_active_per_thread") {
        throw new ThreadBusyError();
      }
      if (code === "23503") throw new ThreadNotFoundError();
      if (error instanceof AttachmentNotAvailableError) throw error;
      throw error;
    } finally {
      client.release();
    }
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const result = await this.pool.query<RunRow>(
      "SELECT * FROM engine_runs WHERE id = $1",
      [runId],
    );
    return result.rows[0] ? toRunRecord(result.rows[0]) : null;
  }

  async findActiveRun(threadId: string): Promise<RunRecord | null> {
    const result = await this.pool.query<RunRow>(
      `SELECT * FROM engine_runs
       WHERE thread_id = $1 AND status IN ('queued', 'running')
       ORDER BY created_at DESC
       LIMIT 1`,
      [threadId],
    );
    return result.rows[0] ? toRunRecord(result.rows[0]) : null;
  }

  async findLatestRun(threadId: string): Promise<RunRecord | null> {
    const result = await this.pool.query<RunRow>(
      `SELECT * FROM engine_runs
       WHERE thread_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [threadId],
    );
    return result.rows[0] ? toRunRecord(result.rows[0]) : null;
  }

  /** Marks a queued run running for in-process subagent execution. */
  async startRunInProcess(runId: string, leaseSeconds: number): Promise<RunRecord | null> {
    const result = await this.pool.query<RunRow>(
      `UPDATE engine_runs
       SET status = 'running',
           started_at = now(),
           heartbeat_at = now(),
           lease_expires_at = now() + ($2::int * interval '1 second')
       WHERE id = $1 AND status = 'queued'
       RETURNING *`,
      [runId, leaseSeconds],
    );
    return result.rows[0] ? toRunRecord(result.rows[0]) : null;
  }

  /**
   * 重新生成最后一轮：删掉最近一次 run 的 assistant 步骤 / tool 结果 / 最终回答
   * （保留用户消息），把旧 run 删除（事件跟着级联），再建一个新的 queued run。
   * 线程忙（有排队/运行中的 run）时由唯一索引兜底抛 ThreadBusyError。
   */
  async retryLastRun(
    threadId: string,
    modelConfig: EngineModelConfig,
    permissionMode: PermissionMode,
  ): Promise<RunRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const thread = await client.query<{ id: string }>(
        "SELECT id FROM engine_threads WHERE id = $1 FOR UPDATE",
        [threadId],
      );
      if ((thread.rowCount ?? 0) === 0) throw new ThreadNotFoundError();
      const last = await client.query<{ id: string }>(
        `SELECT id FROM engine_runs WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [threadId],
      );
      const previousRunId = last.rows[0]?.id ?? null;
      if (previousRunId) {
        await client.query(
          `DELETE FROM engine_messages
           WHERE thread_id = $1 AND run_id = $2 AND role <> 'user'`,
          [threadId, previousRunId],
        );
        await client.query("DELETE FROM engine_runs WHERE id = $1", [previousRunId]);
      } else {
        // 没有历史 run 就退化成普通「重跑」：保留消息，直接新建 run。
      }
      const runId = randomUUID();
      const inserted = await client.query<RunRow>(
        `INSERT INTO engine_runs (id, thread_id, status, model_config, permission_mode)
         VALUES ($1, $2, 'queued', $3::jsonb, $4)
         RETURNING *`,
        [runId, threadId, JSON.stringify(modelConfig), permissionMode],
      );
      await client.query("UPDATE engine_threads SET updated_at = now() WHERE id = $1", [threadId]);
      await client.query("COMMIT");
      return toRunRecord(inserted.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const { code, constraint } = pgError(error);
      if (code === "23505" && constraint === "engine_runs_one_active_per_thread") {
        throw new ThreadBusyError();
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /** Atomically claims the oldest queued run for this engine process. */
  async claimNextRun(leaseSeconds: number): Promise<RunRecord | null> {
    const result = await this.pool.query<RunRow>(
      `UPDATE engine_runs AS run
       SET status = 'running',
           started_at = now(),
           heartbeat_at = now(),
           lease_expires_at = now() + ($1::int * interval '1 second')
       WHERE run.id = (
         SELECT id FROM engine_runs
         WHERE status = 'queued'
         ORDER BY created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING run.*`,
      [leaseSeconds],
    );
    return result.rows[0] ? toRunRecord(result.rows[0]) : null;
  }

  /**
   * Commits the assistant message, the completed status and the terminal
   * run.completed event in one transaction. Returns null when another writer
   * (cancel) already finalized the run.
   */
  async finalizeCompletedRun(
    runId: string,
    threadId: string,
    content: string,
    usage: TokenUsage | null,
    meta: AssistantMeta | null,
  ): Promise<{ messageId: string } | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query(
        `UPDATE engine_runs
         SET status = 'completed',
             usage = $2,
             error = NULL,
             finished_at = now(),
             model_config = ${REDACTED_MODEL_CONFIG}
         WHERE id = $1 AND status = 'running'
         RETURNING id`,
        [runId, usage],
      );
      if ((updated.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return null;
      }
      const messageId = await this.insertAssistantMessage(
        client,
        { threadId, content, usage, meta },
        runId,
      );
      await client.query(
        `INSERT INTO engine_events (run_id, type, data)
         VALUES ($1, 'run.completed', $2::jsonb)`,
        [runId, JSON.stringify({ messageId, usage })],
      );
      await client.query("COMMIT");
      return { messageId };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Finalizes a running run that was cancelled: persists any partial answer,
   * keeps the cancelled status and appends the terminal event atomically.
   */
  async finalizeCancelledRun(input: {
    runId: string;
    threadId: string;
    content: string;
    usage: TokenUsage | null;
    meta: AssistantMeta;
  }): Promise<{ messageId: string | null }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const current = await client.query<{ status: RunStatus }>(
        "SELECT status FROM engine_runs WHERE id = $1 FOR UPDATE",
        [input.runId],
      );
      if (!current.rows[0]) {
        await client.query("ROLLBACK");
        return { messageId: null };
      }
      if (current.rows[0].status === "running") {
        await client.query(
          `UPDATE engine_runs
           SET status = 'cancelled',
               finished_at = now(),
               model_config = ${REDACTED_MODEL_CONFIG}
           WHERE id = $1`,
          [input.runId],
        );
      }
      let messageId: string | null = null;
      if (input.content.trim()) {
        messageId = await this.insertAssistantMessage(
          client,
          {
            threadId: input.threadId,
            content: input.content,
            usage: input.usage,
            meta: { ...input.meta, interrupted: true },
          },
          input.runId,
        );
      }
      await client.query(
        `INSERT INTO engine_events (run_id, type, data)
         VALUES ($1, 'run.cancelled', $2::jsonb)`,
        [input.runId, JSON.stringify({ reason: "cancelled_by_user" })],
      );
      await client.query("COMMIT");
      return { messageId };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Marks a run failed and appends its terminal event in one transaction. */
  async failRun(runId: string, error: string): Promise<RunRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<RunRow>(
        `UPDATE engine_runs
         SET status = 'failed',
             error = $2,
             finished_at = now(),
             model_config = ${REDACTED_MODEL_CONFIG}
         WHERE id = $1 AND status IN ('queued', 'running')
         RETURNING *`,
        [runId, error],
      );
      if ((result.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query(
        `INSERT INTO engine_events (run_id, type, data)
         VALUES ($1, 'run.failed', $2::jsonb)`,
        [runId, JSON.stringify({ error })],
      );
      await client.query("COMMIT");
      return toRunRecord(result.rows[0]!);
    } catch (error_) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error_;
    } finally {
      client.release();
    }
  }

  /**
   * Cancels a queued or running run. A queued run emits its terminal event
   * immediately; a running one is aborted by the worker, which then emits the
   * terminal event after persisting any partial answer.
   */
  async cancelRun(runId: string): Promise<{
    run: RunRecord | null;
    changed: boolean;
    wasRunning: boolean;
  }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const current = await client.query<RunRow>(
        "SELECT * FROM engine_runs WHERE id = $1 FOR UPDATE",
        [runId],
      );
      const row = current.rows[0];
      if (!row) {
        await client.query("COMMIT");
        return { run: null, changed: false, wasRunning: false };
      }
      if (row.status !== "queued" && row.status !== "running") {
        await client.query("COMMIT");
        return { run: toRunRecord(row), changed: false, wasRunning: false };
      }
      const wasRunning = row.status === "running";
      const updated = await client.query<RunRow>(
        `UPDATE engine_runs
         SET status = 'cancelled',
             finished_at = COALESCE(finished_at, now()),
             model_config = ${REDACTED_MODEL_CONFIG}
         WHERE id = $1
         RETURNING *`,
        [runId],
      );
      if (!wasRunning) {
        await client.query(
          `INSERT INTO engine_events (run_id, type, data)
           VALUES ($1, 'run.cancelled', $2)`,
          [runId, { reason: "cancelled_by_user" }],
        );
      }
      await client.query("COMMIT");
      return { run: toRunRecord(updated.rows[0]!), changed: true, wasRunning };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /* ------------------------------ events ---------------------------- */

  async appendEvent(runId: string, event: RunEventPayload): Promise<number> {
    const { type, ...data } = event;
    const result = await this.pool.query<{ id: string }>(
      `INSERT INTO engine_events (run_id, type, data)
       VALUES ($1, $2, $3::jsonb)
       RETURNING id`,
      [runId, type, JSON.stringify(data)],
    );
    return Number(result.rows[0]!.id);
  }

  async listEventsAfter(
    runId: string,
    afterId: number,
    limit = 200,
  ): Promise<Array<{ id: number; event: RunEvent }>> {
    const result = await this.pool.query<{
      id: string;
      type: string;
      data: Record<string, unknown>;
    }>(
      `SELECT id, type, data FROM engine_events
       WHERE run_id = $1 AND id > $2
       ORDER BY id ASC
       LIMIT $3`,
      [runId, afterId, limit],
    );
    return result.rows.map((row) => ({
      id: Number(row.id),
      event: {
        ...row.data,
        runId,
        type: row.type,
      } as RunEvent,
    }));
  }

  /* ---------------------- trace / fork / attachments ---------------- */

  async listRuns(threadId: string): Promise<RunRecord[]> {
    const result = await this.pool.query<RunRow>(
      "SELECT * FROM engine_runs WHERE thread_id = $1 ORDER BY created_at ASC",
      [threadId],
    );
    return result.rows.map(toRunRecord);
  }

  async listHttpLogsForRun(runId: string, limit = 500): Promise<HttpLogDto[]> {
    const result = await this.pool.query<HttpLogRow>(
      `SELECT id, kind, run_id, thread_id, method, url, request_headers, request_body,
              response_status, response_headers, response_body, duration_ms, truncated,
              error, created_at
       FROM infra_http_logs
       WHERE run_id = $1 AND kind = 'llm'
       ORDER BY id ASC
       LIMIT $2`,
      [runId, limit],
    );
    return result.rows.map(toHttpLogDto);
  }

  async listChildThreads(parentThreadId: string): Promise<ThreadRecord[]> {
    const result = await this.pool.query<ThreadRow>(
      "SELECT * FROM engine_threads WHERE parent_thread_id = $1 ORDER BY created_at ASC",
      [parentThreadId],
    );
    return result.rows.map(toThreadRecord);
  }

  async addAttachment(input: {
    id: string;
    threadId: string;
    filename: string;
    path: string;
    mimeType: string | null;
    sizeBytes: number;
  }): Promise<AttachmentDto> {
    await this.pool.query(
      `INSERT INTO engine_attachments (id, thread_id, filename, path, mime_type, size_bytes)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.id, input.threadId, input.filename, input.path, input.mimeType, input.sizeBytes],
    );
    return {
      id: input.id,
      threadId: input.threadId,
      runId: null,
      filename: input.filename,
      path: input.path,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      createdAt: new Date().toISOString(),
    };
  }

  async listAttachments(threadId: string): Promise<AttachmentDto[]> {
    const result = await this.pool.query<{
      id: string;
      thread_id: string;
      run_id: string | null;
      filename: string;
      path: string;
      mime_type: string | null;
      size_bytes: number;
      created_at: Date;
    }>(
      `SELECT id, thread_id, run_id, filename, path, mime_type, size_bytes, created_at
       FROM engine_attachments WHERE thread_id = $1 ORDER BY created_at ASC`,
      [threadId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      threadId: row.thread_id,
      runId: row.run_id,
      filename: row.filename,
      path: row.path,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      createdAt: iso(row.created_at),
    }));
  }

  /** Removes an attachment that no run has consumed yet; returns whether a row was deleted. */
  async deleteUnconsumedAttachment(threadId: string, attachmentId: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM engine_attachments
       WHERE id = $1 AND thread_id = $2 AND run_id IS NULL`,
      [attachmentId, threadId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Copies a thread (devices, plan, compaction checkpoint) and its messages
   * up to a safe boundary into a new thread. The boundary snaps back to the
   * last user message / final assistant answer so the fork never starts in
   * the middle of a tool_call ↔ tool_result pair. Copied messages keep their
   * content / tool_calls / meta but lose run_id (they belong to no run).
   */
  async forkThread(input: {
    fromThreadId: string;
    toThreadId: string;
    /** Inclusive ordinal; null = copy the whole answered history. */
    throughOrdinal: number | null;
  }): Promise<{ thread: ThreadRecord; throughOrdinal: number; messageCount: number }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const sourceResult = await client.query<ThreadRow & { max_ordinal: string | null }>(
        `SELECT t.*, (SELECT max(ordinal) FROM engine_messages WHERE thread_id = t.id) AS max_ordinal
         FROM engine_threads t WHERE t.id = $1 AND t.hidden = false FOR UPDATE`,
        [input.fromThreadId],
      );
      const source = sourceResult.rows[0];
      if (!source) throw new ThreadNotFoundError();
      const requested =
        input.throughOrdinal === null ? Number(source.max_ordinal ?? 0) : input.throughOrdinal;

      const candidates = await client.query<MessageRow>(
        `SELECT * FROM engine_messages WHERE thread_id = $1 AND ordinal <= $2 ORDER BY ordinal ASC`,
        [input.fromThreadId, requested],
      );
      let boundary: MessageRow | null = null;
      for (const row of candidates.rows) {
        if (row.role === "user" || (row.role === "assistant" && !row.tool_calls)) boundary = row;
      }
      if (!boundary) throw new ForkBoundaryError();
      const effective = Number(boundary.ordinal);
      const sourceBoundary = Number(source.compacted_through_ordinal ?? 0);
      const keepSummary = sourceBoundary > 0 && effective >= sourceBoundary;

      const inserted = await client.query<ThreadRow>(
        `INSERT INTO engine_threads
           (id, workspace_id, workspace_name, workspace_path, compaction_summary,
            compacted_through_ordinal, plan)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         RETURNING *`,
        [
          input.toThreadId,
          source.workspace_id,
          source.workspace_name,
          source.workspace_path,
          keepSummary ? source.compaction_summary : null,
          keepSummary ? sourceBoundary : 0,
          JSON.stringify(source.plan ?? null),
        ],
      );
      await client.query(
        `INSERT INTO engine_thread_devices
           (thread_id, device_id, workspace_id, workspace_name, workspace_path, is_primary)
         SELECT $2, device_id, workspace_id, workspace_name, workspace_path, is_primary
         FROM engine_thread_devices WHERE thread_id = $1`,
        [input.fromThreadId, input.toThreadId],
      );
      const copied = await client.query(
        `INSERT INTO engine_messages
           (id, thread_id, role, content, run_id, tool_calls, tool_call_id, name, usage, meta, created_at)
         SELECT gen_random_uuid()::text, $2, role, content, NULL, tool_calls, tool_call_id, name, usage, meta, created_at
         FROM engine_messages WHERE thread_id = $1 AND ordinal <= $3 ORDER BY ordinal ASC`,
        [input.fromThreadId, input.toThreadId, effective],
      );
      await client.query("COMMIT");
      return {
        thread: toThreadRecord(inserted.rows[0]!),
        throughOrdinal: effective,
        messageCount: copied.rowCount ?? 0,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /* ---------------------------- approvals --------------------------- */

  async createApproval(input: {
    runId: string;
    threadId: string;
    toolName: string;
    args: Record<string, unknown>;
    risk: string;
  }): Promise<ApprovalRecord> {
    const id = randomUUID();
    const result = await this.pool.query<ApprovalRow>(
      `INSERT INTO engine_approvals (id, run_id, thread_id, tool_name, args, risk)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       RETURNING *`,
      [id, input.runId, input.threadId, input.toolName, JSON.stringify(input.args), input.risk],
    );
    return toApprovalRecord(result.rows[0]!);
  }

  async getApproval(id: string): Promise<ApprovalRecord | null> {
    const result = await this.pool.query<ApprovalRow>(
      "SELECT * FROM engine_approvals WHERE id = $1",
      [id],
    );
    return result.rows[0] ? toApprovalRecord(result.rows[0]) : null;
  }

  async listPendingApprovals(threadId?: string): Promise<ApprovalRecord[]> {
    const result = await this.pool.query<ApprovalRow>(
      threadId
        ? `SELECT * FROM engine_approvals
           WHERE thread_id = $1 AND status = 'pending'
           ORDER BY created_at ASC`
        : `SELECT * FROM engine_approvals
           WHERE status = 'pending'
           ORDER BY created_at ASC`,
      threadId ? [threadId] : [],
    );
    return result.rows.map(toApprovalRecord);
  }

  async decideApproval(
    id: string,
    decision: { approved: boolean; actor: string; reason?: string | null },
  ): Promise<ApprovalRecord | null> {
    const result = await this.pool.query<ApprovalRow>(
      `UPDATE engine_approvals
       SET status = $2, decided_at = now(), decided_by = $3, reason = $4
       WHERE id = $1 AND status = 'pending'
       RETURNING *`,
      [id, decision.approved ? "approved" : "denied", decision.actor, decision.reason ?? null],
    );
    return result.rows[0] ? toApprovalRecord(result.rows[0]) : null;
  }

  /** Marks a pending approval expired (worker timeout / cancellation). */
  async expireApproval(id: string, reason: string): Promise<void> {
    await this.pool.query(
      `UPDATE engine_approvals
       SET status = 'expired', decided_at = now(), decided_by = 'system', reason = $2
       WHERE id = $1 AND status = 'pending'`,
      [id, reason],
    );
  }

  /* -------------------------- user questions ------------------------ */

  async createUserQuestion(input: {
    runId: string;
    threadId: string;
    questions: UserQuestionItem[];
  }): Promise<UserQuestionRecord> {
    const id = randomUUID();
    const result = await this.pool.query<UserQuestionRow>(
      `INSERT INTO engine_user_questions (id, run_id, thread_id, questions)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING *`,
      [id, input.runId, input.threadId, JSON.stringify(input.questions)],
    );
    return toUserQuestionRecord(result.rows[0]!);
  }

  async getUserQuestion(id: string): Promise<UserQuestionRecord | null> {
    const result = await this.pool.query<UserQuestionRow>(
      "SELECT * FROM engine_user_questions WHERE id = $1",
      [id],
    );
    return result.rows[0] ? toUserQuestionRecord(result.rows[0]) : null;
  }

  /** Marks a pending question expired (ask_user timeout / run cancelled). */
  async expireUserQuestion(id: string, reason: string): Promise<void> {
    await this.pool.query(
      `UPDATE engine_user_questions
       SET status = 'expired', answered_at = now(), reason = $2
       WHERE id = $1 AND status = 'pending'`,
      [id, reason],
    );
  }

  async recordAudit(input: {
    runId: string | null;
    threadId: string | null;
    actor: string;
    action: string;
    toolName?: string | null;
    args?: Record<string, unknown> | null;
    decision: string;
    reason?: string | null;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO engine_audit_logs
         (run_id, thread_id, actor, action, tool_name, args, decision, reason)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [
        input.runId,
        input.threadId,
        input.actor,
        input.action,
        input.toolName ?? null,
        input.args ? JSON.stringify(input.args) : null,
        input.decision,
        input.reason ?? null,
      ],
    );
  }

  async listAuditLogs(threadId: string, limit = 100): Promise<AuditLogRecord[]> {
    const result = await this.pool.query<AuditLogRow>(
      `SELECT * FROM engine_audit_logs
       WHERE thread_id = $1
       ORDER BY id DESC
       LIMIT $2`,
      [threadId, Math.min(500, Math.max(1, limit))],
    );
    return result.rows.map(toAuditLogRecord);
  }

  /* ------------------------------ memories -------------------------- */

  async saveMemory(
    workspaceId: string,
    content: string,
    sourceRunId: string | null,
  ): Promise<MemoryRecord & { created: boolean }> {
    const result = await this.pool.query<MemoryRow & { inserted: boolean }>(
      `INSERT INTO engine_memories (id, workspace_id, content, source_run_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, content) DO UPDATE
       SET updated_at = now(),
           source_run_id = COALESCE(EXCLUDED.source_run_id, engine_memories.source_run_id)
       RETURNING *, (xmax = 0) AS inserted`,
      [randomUUID(), workspaceId, content, sourceRunId],
    );
    const row = result.rows[0]!;
    return { ...toMemoryRecord(row), created: Boolean(row.inserted) };
  }

  async searchMemories(
    workspaceId: string,
    query: string,
    limit = 5,
  ): Promise<MemoryRecord[]> {
    const trimmed = query.trim();
    const result = trimmed
      ? await this.pool.query<MemoryRow>(
          `SELECT * FROM engine_memories
           WHERE workspace_id = $1 AND content ILIKE $2 ESCAPE '\\'
           ORDER BY COALESCE(last_used_at, updated_at) DESC, updated_at DESC
           LIMIT $3`,
          [workspaceId, `%${trimmed.replace(/[\\%_]/g, (char) => `\\${char}`)}%`, limit],
        )
      : await this.pool.query<MemoryRow>(
          `SELECT * FROM engine_memories
           WHERE workspace_id = $1
           ORDER BY COALESCE(last_used_at, updated_at) DESC, updated_at DESC
           LIMIT $2`,
          [workspaceId, limit],
        );
    await this.touchMemories(result.rows);
    return result.rows.map(toMemoryRecord);
  }

  /**
   * Loads the workspace memories injected into the system prompt. The result
   * is bounded by both count and characters so it cannot crowd out the task.
   */
  async listMemoriesForPrompt(
    workspaceId: string,
    limit = 12,
    maxChars = 4000,
  ): Promise<string[]> {
    const result = await this.pool.query<MemoryRow>(
      `SELECT * FROM engine_memories
       WHERE workspace_id = $1
       ORDER BY COALESCE(last_used_at, updated_at) DESC, updated_at DESC
       LIMIT $2`,
      [workspaceId, limit],
    );
    const picked: MemoryRow[] = [];
    let used = 0;
    for (const row of result.rows) {
      const cost = row.content.length + 3;
      if (used + cost > maxChars) break;
      picked.push(row);
      used += cost;
    }
    await this.touchMemories(picked);
    return picked.map((row) => row.content);
  }

  private async touchMemories(rows: readonly MemoryRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.pool.query(
      "UPDATE engine_memories SET last_used_at = now() WHERE id = ANY($1::text[])",
      [rows.map((row) => row.id)],
    );
  }

  /* -------------------------- scheduled tasks ----------------------- */

  async createScheduledTask(input: {
    id: string;
    threadId: string;
    title: string;
    prompt: string;
    cron: string;
    timezone: string;
    nextRunAt: Date;
    modelConfig: EngineModelConfig;
    permissionMode: PermissionMode;
  }): Promise<ScheduledTaskRecord> {
    const result = await this.pool.query<ScheduledTaskRow>(
      `INSERT INTO engine_scheduled_tasks
         (id, thread_id, title, prompt, cron, timezone, next_run_at, model_config, permission_mode)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
       RETURNING *`,
      [
        input.id,
        input.threadId,
        input.title,
        input.prompt,
        input.cron,
        input.timezone,
        input.nextRunAt,
        JSON.stringify(input.modelConfig),
        input.permissionMode,
      ],
    );
    return toScheduledTaskRecord(result.rows[0]!);
  }

  async listScheduledTasks(threadId: string): Promise<ScheduledTaskRecord[]> {
    const result = await this.pool.query<ScheduledTaskRow>(
      "SELECT * FROM engine_scheduled_tasks WHERE thread_id = $1 ORDER BY created_at ASC",
      [threadId],
    );
    return result.rows.map(toScheduledTaskRecord);
  }

  async getScheduledTask(id: string): Promise<ScheduledTaskRecord | null> {
    const result = await this.pool.query<ScheduledTaskRow>(
      "SELECT * FROM engine_scheduled_tasks WHERE id = $1",
      [id],
    );
    return result.rows[0] ? toScheduledTaskRecord(result.rows[0]) : null;
  }

  async updateScheduledTask(
    id: string,
    patch: {
      title?: string;
      prompt?: string;
      cron?: string;
      timezone?: string;
      enabled?: boolean;
      nextRunAt?: Date;
    },
  ): Promise<ScheduledTaskRecord | null> {
    const result = await this.pool.query<ScheduledTaskRow>(
      `UPDATE engine_scheduled_tasks
       SET title = COALESCE($2, title),
           prompt = COALESCE($3, prompt),
           cron = COALESCE($4, cron),
           timezone = COALESCE($5, timezone),
           enabled = COALESCE($6, enabled),
           next_run_at = COALESCE($7, next_run_at),
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        patch.title ?? null,
        patch.prompt ?? null,
        patch.cron ?? null,
        patch.timezone ?? null,
        patch.enabled ?? null,
        patch.nextRunAt ?? null,
      ],
    );
    return result.rows[0] ? toScheduledTaskRecord(result.rows[0]) : null;
  }

  /** Deletes a task and returns its thread id (null when it did not exist). */
  async deleteScheduledTask(id: string): Promise<string | null> {
    const result = await this.pool.query<{ thread_id: string }>(
      "DELETE FROM engine_scheduled_tasks WHERE id = $1 RETURNING thread_id",
      [id],
    );
    return result.rows[0]?.thread_id ?? null;
  }

  async listDueScheduledTasks(limit = 20): Promise<ScheduledTaskRecord[]> {
    const result = await this.pool.query<ScheduledTaskRow>(
      `SELECT * FROM engine_scheduled_tasks
       WHERE enabled AND next_run_at <= now()
       ORDER BY next_run_at ASC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map(toScheduledTaskRecord);
  }

  /**
   * Optimistic claim: pushes next_run_at forward so a second scheduler cannot
   * pick the same due row; returns null when another worker already claimed it.
   */
  async claimScheduledTask(id: string, expectedNextRunAt: string): Promise<ScheduledTaskRecord | null> {
    const result = await this.pool.query<ScheduledTaskRow>(
      `UPDATE engine_scheduled_tasks
       SET next_run_at = now() + interval '1 hour', updated_at = now()
       WHERE id = $1 AND enabled AND next_run_at = $2::timestamptz
       RETURNING *`,
      [id, expectedNextRunAt],
    );
    return result.rows[0] ? toScheduledTaskRecord(result.rows[0]) : null;
  }

  async markScheduledTaskRun(id: string, nextRunAt: Date, runId: string | null): Promise<void> {
    await this.pool.query(
      `UPDATE engine_scheduled_tasks
       SET last_run_at = now(), last_run_id = $3, next_run_at = $2, updated_at = now()
       WHERE id = $1`,
      [id, nextRunAt, runId],
    );
  }
}

export type { ActiveRunDto };
