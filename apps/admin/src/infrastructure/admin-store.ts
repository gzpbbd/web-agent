import type {
  ConversationDto,
  EngineModelConfig,
  ModelDto,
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
  created_at: Date;
  updated_at: Date;
}

interface WorkspaceRow {
  id: string;
  user_id: string;
  name: string;
  path: string;
  created_at: Date;
  updated_at: Date;
}

interface ConversationRow {
  id: string;
  user_id: string;
  workspace_id: string;
  model_id: string;
  title: string;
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
  };
}

function toWorkspaceDto(row: WorkspaceRow): WorkspaceDto {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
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
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO admin_models (id, user_id, name, base_url, api_key, model)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE
       SET name = EXCLUDED.name,
           base_url = EXCLUDED.base_url,
           api_key = EXCLUDED.api_key,
           model = EXCLUDED.model,
           updated_at = now()`,
      [input.id, input.userId, input.name, input.baseUrl, input.apiKey, input.model],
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
  }): Promise<WorkspaceDto> {
    const result = await this.pool.query<WorkspaceRow>(
      `INSERT INTO admin_workspaces (id, user_id, name, path)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [input.id, input.userId, input.name, input.path],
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
  }): Promise<ConversationRecord> {
    await this.pool.query(
      `INSERT INTO admin_conversations (id, user_id, workspace_id, model_id, title)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.id, input.userId, input.workspaceId, input.modelId, input.title],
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
}
