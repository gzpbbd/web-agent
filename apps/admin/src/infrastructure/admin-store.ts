import type {
  ConversationDto,
  ApprovalDto,
  ApprovalStatus,
  EngineModelConfig,
  HttpLogDto,
  ModelDto,
  PermissionMode,
  UserDto,
  WorkspaceDto,
} from "@web-agent/contracts";
import type { DbPool } from "@web-agent/database";

export interface ConversationRecord extends ConversationDto {
  userId: string;
  modelId: string;
}

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  created_at: Date;
}

interface ModelRow {
  id: string;
  user_id: string;
  name: string;
  base_url: string;
  api_key: string;
  model: string;
  context_window: number;
  created_at: Date;
  updated_at: Date;
}

interface WorkspaceRow {
  id: string;
  user_id: string;
  name: string;
  path: string;
  device_id: string;
  created_at: Date;
  updated_at: Date;
}

interface ConversationRow {
  id: string;
  user_id: string;
  workspace_id: string;
  model_id: string;
  title: string;
  permission_mode: PermissionMode;
  forked_from_id: string | null;
  forked_at_ordinal: string | number | null;
  created_at: Date;
  updated_at: Date;
  workspace_name: string;
  workspace_path: string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toUserDto(row: UserRow): UserDto {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    createdAt: iso(row.created_at),
  };
}

function toModelDto(row: ModelRow): ModelDto {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    model: row.model,
    contextWindow: row.context_window,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toModelConfig(row: ModelRow): EngineModelConfig {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    apiKey: row.api_key,
    model: row.model,
    contextWindow: row.context_window,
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

function toApprovalDto(row: ApprovalRow): ApprovalDto {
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
    decidedAt: row.decided_at ? iso(row.decided_at) : null,
    decidedBy: row.decided_by,
  };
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

function toWorkspaceDto(row: WorkspaceRow): WorkspaceDto {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    deviceId: row.device_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toConversationRecord(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    workspacePath: row.workspace_path,
    modelId: row.model_id,
    title: row.title,
    permissionMode: row.permission_mode,
    forkedFromId: row.forked_from_id ?? null,
    forkedAtOrdinal:
      row.forked_at_ordinal === null ? null : Number(row.forked_at_ordinal),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

/**
 * 管理端业务数据访问。只读写 admin_* 表；
 * 会话消息、运行、事件等 harness 数据一律通过 EngineClient 的 HTTP 接口。
 */
export class AdminStore {
  constructor(private readonly pool: DbPool) {}

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  /* ------------------------------- users ---------------------------- */

  async listUsers(): Promise<UserDto[]> {
    const result = await this.pool.query<UserRow>(
      "SELECT * FROM admin_users ORDER BY created_at ASC, id ASC",
    );
    return result.rows.map(toUserDto);
  }

  async getUser(id: string): Promise<UserDto | null> {
    const result = await this.pool.query<UserRow>(
      "SELECT * FROM admin_users WHERE id = $1",
      [id],
    );
    return result.rows[0] ? toUserDto(result.rows[0]) : null;
  }

  async upsertSeedUser(input: {
    id: string;
    username: string;
    displayName: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO admin_users (id, username, display_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE
       SET username = EXCLUDED.username, display_name = EXCLUDED.display_name`,
      [input.id, input.username, input.displayName],
    );
  }

  /* ------------------------------- models --------------------------- */

  async upsertUserModel(input: {
    id: string;
    userId: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    model: string;
    contextWindow: number;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO admin_models (id, user_id, name, base_url, api_key, model, context_window)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE
       SET name = EXCLUDED.name,
           base_url = EXCLUDED.base_url,
           api_key = EXCLUDED.api_key,
           model = EXCLUDED.model,
           context_window = EXCLUDED.context_window,
           updated_at = now()`,
      [
        input.id,
        input.userId,
        input.name,
        input.baseUrl,
        input.apiKey,
        input.model,
        input.contextWindow,
      ],
    );
  }

  async listModels(userId: string): Promise<ModelDto[]> {
    const result = await this.pool.query<ModelRow>(
      "SELECT * FROM admin_models WHERE user_id = $1 ORDER BY created_at ASC, id ASC",
      [userId],
    );
    return result.rows.map(toModelDto);
  }

  /** Internal only: includes apiKey and is forwarded to the engine on a run. */
  async getModelConfig(userId: string, modelId: string): Promise<EngineModelConfig | null> {
    const result = await this.pool.query<ModelRow>(
      "SELECT * FROM admin_models WHERE id = $1 AND user_id = $2",
      [modelId, userId],
    );
    return result.rows[0] ? toModelConfig(result.rows[0]) : null;
  }

  /* ----------------------------- workspaces ------------------------- */

  async listWorkspaces(userId: string): Promise<WorkspaceDto[]> {
    const result = await this.pool.query<WorkspaceRow>(
      "SELECT * FROM admin_workspaces WHERE user_id = $1 ORDER BY created_at ASC, name ASC",
      [userId],
    );
    return result.rows.map(toWorkspaceDto);
  }

  async getWorkspace(userId: string, workspaceId: string): Promise<WorkspaceDto | null> {
    const result = await this.pool.query<WorkspaceRow>(
      "SELECT * FROM admin_workspaces WHERE id = $1 AND user_id = $2",
      [workspaceId, userId],
    );
    return result.rows[0] ? toWorkspaceDto(result.rows[0]) : null;
  }

  async createWorkspace(input: {
    id: string;
    userId: string;
    name: string;
    path: string;
    deviceId: string;
  }): Promise<WorkspaceDto> {
    const result = await this.pool.query<WorkspaceRow>(
      `INSERT INTO admin_workspaces (id, user_id, name, path, device_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [input.id, input.userId, input.name, input.path, input.deviceId],
    );
    return toWorkspaceDto(result.rows[0]!);
  }

  async renameWorkspace(
    userId: string,
    workspaceId: string,
    name: string,
  ): Promise<WorkspaceDto | null> {
    const result = await this.pool.query<WorkspaceRow>(
      `UPDATE admin_workspaces
       SET name = $3, updated_at = now()
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [workspaceId, userId, name],
    );
    return result.rows[0] ? toWorkspaceDto(result.rows[0]) : null;
  }

  /* --------------------------- conversations ------------------------ */

  async listConversations(userId: string): Promise<ConversationRecord[]> {
    const result = await this.pool.query<ConversationRow>(
      `SELECT c.id, c.user_id, c.workspace_id, c.model_id, c.title,
              c.permission_mode, c.forked_from_id, c.forked_at_ordinal,
              c.created_at, c.updated_at, w.name AS workspace_name, w.path AS workspace_path
       FROM admin_conversations c
       JOIN admin_workspaces w ON w.id = c.workspace_id
       WHERE c.user_id = $1
       ORDER BY c.updated_at DESC`,
      [userId],
    );
    return result.rows.map(toConversationRecord);
  }

  async getConversation(
    userId: string,
    conversationId: string,
  ): Promise<ConversationRecord | null> {
    const result = await this.pool.query<ConversationRow>(
      `SELECT c.id, c.user_id, c.workspace_id, c.model_id, c.title,
              c.permission_mode, c.forked_from_id, c.forked_at_ordinal,
              c.created_at, c.updated_at, w.name AS workspace_name, w.path AS workspace_path
       FROM admin_conversations c
       JOIN admin_workspaces w ON w.id = c.workspace_id
       WHERE c.id = $1 AND c.user_id = $2`,
      [conversationId, userId],
    );
    return result.rows[0] ? toConversationRecord(result.rows[0]) : null;
  }

  async createConversation(input: {
    id: string;
    userId: string;
    workspaceId: string;
    modelId: string;
    title: string;
    permissionMode?: PermissionMode;
    forkedFromId?: string | null;
    forkedAtOrdinal?: number | null;
  }): Promise<ConversationRecord> {
    await this.pool.query(
      `INSERT INTO admin_conversations
         (id, user_id, workspace_id, model_id, title, permission_mode, forked_from_id, forked_at_ordinal)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        input.id,
        input.userId,
        input.workspaceId,
        input.modelId,
        input.title,
        input.permissionMode ?? "auto",
        input.forkedFromId ?? null,
        input.forkedAtOrdinal ?? null,
      ],
    );
    const created = await this.getConversation(input.userId, input.id);
    if (!created) throw new Error("无法创建对话");
    return created;
  }

  async touchConversation(
    userId: string,
    conversationId: string,
    updates: { title?: string | null; modelId?: string | null } = {},
  ): Promise<ConversationRecord | null> {
    await this.pool.query(
      `UPDATE admin_conversations
       SET updated_at = now(),
           title = COALESCE($3, title),
           model_id = COALESCE($4, model_id)
       WHERE id = $1 AND user_id = $2`,
      [conversationId, userId, updates.title ?? null, updates.modelId ?? null],
    );
    return this.getConversation(userId, conversationId);
  }

  async updateConversationPermissionMode(
    userId: string,
    conversationId: string,
    permissionMode: PermissionMode,
  ): Promise<ConversationRecord | null> {
    await this.pool.query(
      `UPDATE admin_conversations
       SET permission_mode = $3, updated_at = now()
       WHERE id = $1 AND user_id = $2`,
      [conversationId, userId, permissionMode],
    );
    return this.getConversation(userId, conversationId);
  }

  /* ----------------------------- http logs -------------------------- */

  /**
   * Reads the switchable HTTP request log for conversations owned by `userId`.
   * `infra_http_logs` is shared infrastructure, so ownership is enforced by
   * joining the conversation index instead of trusting run/thread ids.
   */
  async listHttpLogs(
    userId: string,
    options: { runId?: string; limit?: number } = {},
  ): Promise<HttpLogDto[]> {
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));
    const result = await this.pool.query<HttpLogRow>(
      `SELECT l.id, l.kind, l.run_id, l.thread_id, l.method, l.url,
              l.request_headers, l.request_body, l.response_status, l.response_headers,
              l.response_body, l.duration_ms, l.truncated, l.error, l.created_at
       FROM infra_http_logs l
       JOIN admin_conversations c ON c.id = l.thread_id
       WHERE c.user_id = $1
         AND ($2::text IS NULL OR l.run_id = $2)
       ORDER BY l.id DESC
       LIMIT $3`,
      [userId, options.runId ?? null, limit],
    );
    return result.rows.map(toHttpLogDto);
  }

  /* ----------------------------- approvals -------------------------- */

  async listPendingApprovals(userId: string): Promise<ApprovalDto[]> {
    const result = await this.pool.query<ApprovalRow>(
      `SELECT a.id, a.run_id, a.thread_id, a.tool_name, a.args, a.risk,
              a.status, a.reason, a.created_at, a.decided_at, a.decided_by
       FROM engine_approvals a
       JOIN admin_conversations c ON c.id = a.thread_id
       WHERE c.user_id = $1 AND a.status = 'pending'
       ORDER BY a.created_at ASC`,
      [userId],
    );
    return result.rows.map(toApprovalDto);
  }

  async getApproval(approvalId: string): Promise<ApprovalDto | null> {
    const result = await this.pool.query<ApprovalRow>(
      `SELECT id, run_id, thread_id, tool_name, args, risk, status, reason,
              created_at, decided_at, decided_by
       FROM engine_approvals WHERE id = $1`,
      [approvalId],
    );
    return result.rows[0] ? toApprovalDto(result.rows[0]) : null;
  }

  async decideApproval(
    approvalId: string,
    decision: { approved: boolean; actor: string; reason?: string | null },
  ): Promise<ApprovalDto | null> {
    const result = await this.pool.query<ApprovalRow>(
      `UPDATE engine_approvals
       SET status = $2, decided_at = now(), decided_by = $3, reason = $4
       WHERE id = $1 AND status = 'pending'
       RETURNING *`,
      [approvalId, decision.approved ? "approved" : "denied", decision.actor, decision.reason ?? null],
    );
    return result.rows[0] ? toApprovalDto(result.rows[0]) : null;
  }
}
