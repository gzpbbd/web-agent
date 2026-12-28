import type {
  ConversationDto,
  ApprovalDto,
  ApprovalStatus,
  EngineModelConfig,
  HttpLogDto,
  ModelDto,
  PermissionMode,
  UserDto,
  UserQuestionAnswer,
  UserQuestionDto,
  UserQuestionItem,
  UserQuestionStatus,
  WorkspaceDto,
} from "@web-agent/contracts";
import type { DbPool } from "@web-agent/database";
import { maskApiKey } from "../domain/password.ts";

export interface ConversationRecord extends ConversationDto {
  userId: string;
  modelId: string;
}

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  email: string | null;
  password_hash: string | null;
  email_verified_at: Date | null;
  role: string;
  created_at: Date;
}

export interface UserAuthRecord extends UserDto {
  passwordHash: string | null;
}

interface ModelRow {
  id: string;
  user_id: string;
  provider: string;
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
    email: row.email ?? null,
    emailVerified: Boolean(row.email_verified_at),
    role: row.role === "admin" ? "admin" : "user",
    createdAt: iso(row.created_at),
  };
}

function toModelDto(row: ModelRow): ModelDto {
  return {
    id: row.id,
    provider: row.provider ?? "custom",
    name: row.name,
    baseUrl: row.base_url,
    model: row.model,
    contextWindow: row.context_window,
    apiKeyHint: maskApiKey(row.api_key),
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

function toUserQuestionDto(row: UserQuestionRow): UserQuestionDto {
  return {
    id: row.id,
    runId: row.run_id,
    threadId: row.thread_id,
    questions: Array.isArray(row.questions) ? row.questions : [],
    answers: row.answers ?? null,
    status: row.status,
    reason: row.reason ?? null,
    createdAt: iso(row.created_at),
    answeredAt: row.answered_at ? iso(row.answered_at) : null,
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
    email: string;
    passwordHash: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO admin_users (id, username, display_name, email, password_hash, email_verified_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (id) DO UPDATE
       SET username = EXCLUDED.username,
           display_name = EXCLUDED.display_name,
           email = COALESCE(admin_users.email, EXCLUDED.email),
           password_hash = COALESCE(admin_users.password_hash, EXCLUDED.password_hash),
           email_verified_at = COALESCE(admin_users.email_verified_at, now())`,
      [input.id, input.username, input.displayName, input.email, input.passwordHash],
    );
  }

  /* --------------------------- v6: accounts ------------------------- */

  /** Login lookup by username OR email (case-insensitive); returns the password hash too. */
  async findUserForLogin(account: string): Promise<UserAuthRecord | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT * FROM admin_users
       WHERE lower(username) = lower($1) OR lower(email) = lower($1)
       LIMIT 1`,
      [account],
    );
    const row = result.rows[0];
    if (!row) return null;
    return { ...toUserDto(row), passwordHash: row.password_hash };
  }

  async findUserByEmail(email: string): Promise<UserDto | null> {
    const result = await this.pool.query<UserRow>(
      "SELECT * FROM admin_users WHERE lower(email) = lower($1) LIMIT 1",
      [email],
    );
    return result.rows[0] ? toUserDto(result.rows[0]) : null;
  }

  async findUserAuthById(userId: string): Promise<UserAuthRecord | null> {
    const result = await this.pool.query<UserRow>("SELECT * FROM admin_users WHERE id = $1", [userId]);
    const row = result.rows[0];
    if (!row) return null;
    return { ...toUserDto(row), passwordHash: row.password_hash };
  }

  async createUser(input: {
    id: string;
    username: string;
    displayName: string;
    email: string;
    passwordHash: string;
    role?: "user" | "admin";
  }): Promise<UserDto | null> {
    const result = await this.pool.query<UserRow>(
      `INSERT INTO admin_users (id, username, display_name, email, password_hash, email_verified_at, role)
       VALUES ($1, $2, $3, $4, $5, now(), $6)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [input.id, input.username, input.displayName, input.email, input.passwordHash, input.role ?? "user"],
    );
    return result.rows[0] ? toUserDto(result.rows[0]) : null;
  }

  async setUserRole(userId: string, role: "user" | "admin"): Promise<void> {
    await this.pool.query("UPDATE admin_users SET role = $2 WHERE id = $1", [userId, role]);
  }

  /* ---------------------- v9: rate limit / security ------------------ */

  /**
   * 固定窗口限流：同 key 在 windowSeconds 内最多 limit 次。
   * 一条 SQL upsert 完成「过期则重置 / 未过期则 +1」，多实例并发安全（行锁）。
   */
  async consumeRateLimit(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<{ allowed: boolean; count: number; retryAfterSeconds: number }> {
    const result = await this.pool.query<{ count: number; window_start: Date }>(
      `INSERT INTO admin_rate_limits (key, window_start, count) VALUES ($1, now(), 1)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE
           WHEN admin_rate_limits.window_start < now() - ($2::int * interval '1 second') THEN 1
           ELSE admin_rate_limits.count + 1 END,
         window_start = CASE
           WHEN admin_rate_limits.window_start < now() - ($2::int * interval '1 second') THEN now()
           ELSE admin_rate_limits.window_start END
       RETURNING count, window_start`,
      [key, windowSeconds],
    );
    const row = result.rows[0]!;
    const count = Number(row.count);
    const elapsed = (Date.now() - new Date(row.window_start).getTime()) / 1000;
    const retryAfterSeconds = Math.max(1, Math.ceil(windowSeconds - elapsed));
    return { allowed: count <= limit, count, retryAfterSeconds };
  }

  async resetRateLimit(key: string): Promise<void> {
    await this.pool.query("DELETE FROM admin_rate_limits WHERE key = $1", [key]);
  }

  async recordSecurityEvent(input: {
    type: string;
    userId?: string | null;
    account?: string | null;
    ip?: string | null;
    detail?: Record<string, unknown> | null;
  }): Promise<void> {
    await this.pool
      .query(
        `INSERT INTO admin_security_events (type, user_id, account, ip, detail)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          input.type,
          input.userId ?? null,
          input.account ?? null,
          input.ip ?? null,
          input.detail ? JSON.stringify(input.detail) : null,
        ],
      )
      .catch(() => undefined);
  }

  async listSecurityEvents(limit = 100): Promise<
    Array<{ id: number; at: string; type: string; userId: string | null; account: string | null; ip: string | null; detail: Record<string, unknown> | null }>
  > {
    const result = await this.pool.query<{
      id: string;
      at: Date;
      type: string;
      user_id: string | null;
      account: string | null;
      ip: string | null;
      detail: Record<string, unknown> | null;
    }>(
      `SELECT id, at, type, user_id, account, ip, detail FROM admin_security_events
       ORDER BY at DESC, id DESC LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    return result.rows.map((row) => ({
      id: Number(row.id),
      at: iso(row.at),
      type: row.type,
      userId: row.user_id,
      account: row.account,
      ip: row.ip,
      detail: row.detail,
    }));
  }

  async setUserPassword(userId: string, passwordHash: string): Promise<void> {
    await this.pool.query("UPDATE admin_users SET password_hash = $2 WHERE id = $1", [
      userId,
      passwordHash,
    ]);
  }

  async createSession(input: { id: string; userId: string; expiresAt: Date }): Promise<void> {
    await this.pool.query(
      `INSERT INTO admin_sessions (id, user_id, expires_at) VALUES ($1, $2, $3)`,
      [input.id, input.userId, input.expiresAt],
    );
  }

  async findSessionUser(sessionId: string): Promise<UserDto | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT u.* FROM admin_sessions s
       JOIN admin_users u ON u.id = s.user_id
       WHERE s.id = $1 AND s.expires_at > now()`,
      [sessionId],
    );
    if (!result.rows[0]) return null;
    void this.pool
      .query("UPDATE admin_sessions SET last_seen_at = now() WHERE id = $1", [sessionId])
      .catch(() => undefined);
    return toUserDto(result.rows[0]);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.pool.query("DELETE FROM admin_sessions WHERE id = $1", [sessionId]);
  }

  async deleteUserSessions(userId: string): Promise<void> {
    await this.pool.query("DELETE FROM admin_sessions WHERE user_id = $1", [userId]);
  }

  async pruneExpiredSessions(): Promise<void> {
    await this.pool.query("DELETE FROM admin_sessions WHERE expires_at <= now()");
  }

  async createEmailCode(input: {
    email: string;
    purpose: "register" | "reset";
    codeHash: string;
    expiresAt: Date;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO admin_email_codes (email, purpose, code_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [input.email, input.purpose, input.codeHash, input.expiresAt],
    );
  }

  async latestEmailCode(
    email: string,
    purpose: "register" | "reset",
  ): Promise<{
    id: string;
    codeHash: string;
    attempts: number;
    expiresAt: Date;
    consumedAt: Date | null;
    createdAt: Date;
  } | null> {
    const result = await this.pool.query<{
      id: string;
      code_hash: string;
      attempts: number;
      expires_at: Date;
      consumed_at: Date | null;
      created_at: Date;
    }>(
      `SELECT id, code_hash, attempts, expires_at, consumed_at, created_at
       FROM admin_email_codes
       WHERE email = $1 AND purpose = $2
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [email, purpose],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      codeHash: row.code_hash,
      attempts: row.attempts,
      expiresAt: row.expires_at,
      consumedAt: row.consumed_at,
      createdAt: row.created_at,
    };
  }

  async recordEmailCodeAttempt(codeId: string): Promise<number> {
    const result = await this.pool.query<{ attempts: number }>(
      "UPDATE admin_email_codes SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts",
      [codeId],
    );
    return result.rows[0]?.attempts ?? 0;
  }

  async consumeEmailCode(codeId: string): Promise<void> {
    await this.pool.query("UPDATE admin_email_codes SET consumed_at = now() WHERE id = $1", [codeId]);
  }

  /* ------------------------------- models --------------------------- */

  async upsertUserModel(input: {
    id: string;
    userId: string;
    provider?: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    model: string;
    contextWindow: number;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO admin_models (id, user_id, provider, name, base_url, api_key, model, context_window)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE
       SET provider = EXCLUDED.provider,
           name = EXCLUDED.name,
           base_url = EXCLUDED.base_url,
           api_key = EXCLUDED.api_key,
           model = EXCLUDED.model,
           context_window = EXCLUDED.context_window,
           updated_at = now()`,
      [
        input.id,
        input.userId,
        input.provider ?? "custom",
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

  /** v6: 账号自己添加 / 编辑 / 删除模型配置。 */
  async createUserModel(input: {
    id: string;
    userId: string;
    provider: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    model: string;
    contextWindow: number;
  }): Promise<ModelDto> {
    const result = await this.pool.query<ModelRow>(
      `INSERT INTO admin_models (id, user_id, provider, name, base_url, api_key, model, context_window)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [input.id, input.userId, input.provider, input.name, input.baseUrl, input.apiKey, input.model, input.contextWindow],
    );
    return toModelDto(result.rows[0]!);
  }

  async updateUserModel(
    userId: string,
    modelId: string,
    patch: {
      name?: string;
      baseUrl?: string;
      apiKey?: string | null;
      model?: string;
      contextWindow?: number;
    },
  ): Promise<ModelDto | null> {
    const result = await this.pool.query<ModelRow>(
      `UPDATE admin_models
       SET name = COALESCE($3, name),
           base_url = COALESCE($4, base_url),
           api_key = COALESCE($5, api_key),
           model = COALESCE($6, model),
           context_window = COALESCE($7, context_window),
           updated_at = now()
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [
        modelId,
        userId,
        patch.name ?? null,
        patch.baseUrl ?? null,
        patch.apiKey ?? null,
        patch.model ?? null,
        patch.contextWindow ?? null,
      ],
    );
    return result.rows[0] ? toModelDto(result.rows[0]) : null;
  }

  async countConversationsUsingModel(userId: string, modelId: string): Promise<number> {
    const result = await this.pool.query<{ count: string }>(
      "SELECT count(*) AS count FROM admin_conversations WHERE user_id = $1 AND model_id = $2",
      [userId, modelId],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async deleteUserModel(userId: string, modelId: string): Promise<boolean> {
    const result = await this.pool.query(
      "DELETE FROM admin_models WHERE id = $1 AND user_id = $2",
      [modelId, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async deleteConversation(userId: string, conversationId: string): Promise<boolean> {
    const result = await this.pool.query(
      "DELETE FROM admin_conversations WHERE id = $1 AND user_id = $2",
      [conversationId, userId],
    );
    return (result.rowCount ?? 0) > 0;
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

  /* -------------------------- user questions ------------------------ */

  async listPendingQuestions(userId: string): Promise<UserQuestionDto[]> {
    const result = await this.pool.query<UserQuestionRow>(
      `SELECT q.id, q.run_id, q.thread_id, q.questions, q.answers, q.status, q.reason,
              q.created_at, q.answered_at
       FROM engine_user_questions q
       JOIN admin_conversations c ON c.id = q.thread_id
       WHERE c.user_id = $1 AND q.status = 'pending'
       ORDER BY q.created_at ASC`,
      [userId],
    );
    return result.rows.map(toUserQuestionDto);
  }

  async getQuestion(questionId: string): Promise<UserQuestionDto | null> {
    const result = await this.pool.query<UserQuestionRow>(
      `SELECT id, run_id, thread_id, questions, answers, status, reason, created_at, answered_at
       FROM engine_user_questions WHERE id = $1`,
      [questionId],
    );
    return result.rows[0] ? toUserQuestionDto(result.rows[0]) : null;
  }

  /** pending → answered / skipped. Returns null when someone else already resolved it. */
  async resolveQuestion(
    questionId: string,
    resolution: { status: "answered" | "skipped"; answers: UserQuestionAnswer[] | null },
  ): Promise<UserQuestionDto | null> {
    const result = await this.pool.query<UserQuestionRow>(
      `UPDATE engine_user_questions
       SET status = $2, answers = $3::jsonb, answered_at = now()
       WHERE id = $1 AND status = 'pending'
       RETURNING id, run_id, thread_id, questions, answers, status, reason, created_at, answered_at`,
      [questionId, resolution.status, resolution.answers ? JSON.stringify(resolution.answers) : null],
    );
    return result.rows[0] ? toUserQuestionDto(result.rows[0]) : null;
  }
}
