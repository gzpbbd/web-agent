import { randomUUID } from "node:crypto";
import type {
  AgentDto,
  ConversationDto,
  UserDto,
} from "@web-agent/contracts";
import type { DbPool } from "@web-agent/database";
import { DEFAULT_AGENT } from "../domain/defaults.ts";

export interface ConversationRecord extends ConversationDto {
  userId: string;
}

interface UserRow {
  id: string;
  display_name: string;
  created_at: Date;
}

interface AgentRow {
  id: string;
  user_id: string;
  name: string;
  description: string;
  system_prompt: string;
  model: string | null;
  is_default: boolean;
  created_at: Date;
  updated_at: Date;
}

interface ConversationRow {
  id: string;
  user_id: string;
  agent_id: string;
  title: string;
  created_at: Date;
  updated_at: Date;
  agent_name: string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toUserDto(row: UserRow): UserDto {
  return {
    id: row.id,
    displayName: row.display_name,
    createdAt: iso(row.created_at),
  };
}

function toAgentDto(row: AgentRow): AgentDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    systemPrompt: row.system_prompt,
    model: row.model,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toConversationRecord(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    userId: row.user_id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    title: row.title,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export interface CreateGuestAccountInput {
  userId: string;
  displayName: string;
  tokenHash: string;
  expiresAt: Date;
  agentId: string;
  agentName: string;
  agentDescription: string;
  systemPrompt: string;
}

/**
 * 管理端业务数据库访问。只读写 admin_* 表；
 * 会话内容等 harness 数据一律走 EngineClient 的 HTTP 接口。
 */
export class AdminStore {
  constructor(private readonly pool: DbPool) {}

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  /* ----------------------------- accounts --------------------------- */

  async findUserBySession(tokenHash: string): Promise<UserDto | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT u.id, u.display_name, u.created_at
       FROM admin_sessions s
       JOIN admin_users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [tokenHash],
    );
    return result.rows[0] ? toUserDto(result.rows[0]) : null;
  }

  /** Creates the local user, its default agent and session atomically. */
  async createGuestAccount(input: CreateGuestAccountInput): Promise<UserDto> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const userResult = await client.query<UserRow>(
        `INSERT INTO admin_users (id, display_name)
         VALUES ($1, $2)
         RETURNING id, display_name, created_at`,
        [input.userId, input.displayName],
      );
      await client.query(
        `INSERT INTO admin_agents
           (id, user_id, name, description, system_prompt, is_default)
         VALUES ($1, $2, $3, $4, $5, true)`,
        [
          input.agentId,
          input.userId,
          input.agentName,
          input.agentDescription,
          input.systemPrompt,
        ],
      );
      await client.query(
        `INSERT INTO admin_sessions (token_hash, user_id, expires_at)
         VALUES ($1, $2, $3)`,
        [input.tokenHash, input.userId, input.expiresAt],
      );
      await client.query("COMMIT");
      return toUserDto(userResult.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /* ------------------------------ agents ---------------------------- */

  private async findDefaultAgent(userId: string): Promise<AgentDto | null> {
    const result = await this.pool.query<AgentRow>(
      `SELECT * FROM admin_agents
       WHERE user_id = $1 AND is_default = true
       LIMIT 1`,
      [userId],
    );
    return result.rows[0] ? toAgentDto(result.rows[0]) : null;
  }

  async ensureDefaultAgent(userId: string): Promise<AgentDto> {
    const existing = await this.findDefaultAgent(userId);
    if (existing) return existing;
    const id = `agt_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    await this.pool.query(
      `INSERT INTO admin_agents
         (id, user_id, name, description, system_prompt, is_default)
       VALUES ($1, $2, $3, $4, $5, true)
       ON CONFLICT DO NOTHING`,
      [id, userId, DEFAULT_AGENT.name, DEFAULT_AGENT.description, DEFAULT_AGENT.systemPrompt],
    );
    const created = await this.findDefaultAgent(userId);
    if (!created) throw new Error("无法创建默认 Agent");
    return created;
  }

  async getAgent(userId: string, agentId: string): Promise<AgentDto | null> {
    const result = await this.pool.query<AgentRow>(
      "SELECT * FROM admin_agents WHERE id = $1 AND user_id = $2",
      [agentId, userId],
    );
    return result.rows[0] ? toAgentDto(result.rows[0]) : null;
  }

  async listAgents(userId: string): Promise<AgentDto[]> {
    const result = await this.pool.query<AgentRow>(
      "SELECT * FROM admin_agents WHERE user_id = $1 ORDER BY is_default DESC, created_at ASC",
      [userId],
    );
    return result.rows.map(toAgentDto);
  }

  /* --------------------------- conversations ------------------------ */

  async listConversations(userId: string): Promise<ConversationRecord[]> {
    const result = await this.pool.query<ConversationRow>(
      `SELECT c.id, c.user_id, c.agent_id, c.title, c.created_at, c.updated_at,
              a.name AS agent_name
       FROM admin_conversations c
       JOIN admin_agents a ON a.id = c.agent_id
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
      `SELECT c.id, c.user_id, c.agent_id, c.title, c.created_at, c.updated_at,
              a.name AS agent_name
       FROM admin_conversations c
       JOIN admin_agents a ON a.id = c.agent_id
       WHERE c.id = $1 AND c.user_id = $2`,
      [conversationId, userId],
    );
    return result.rows[0] ? toConversationRecord(result.rows[0]) : null;
  }

  async createConversation(input: {
    id: string;
    userId: string;
    agentId: string;
    title: string;
  }): Promise<ConversationRecord> {
    await this.pool.query(
      `INSERT INTO admin_conversations (id, user_id, agent_id, title)
       VALUES ($1, $2, $3, $4)`,
      [input.id, input.userId, input.agentId, input.title],
    );
    const created = await this.getConversation(input.userId, input.id);
    if (!created) throw new Error("无法创建对话");
    return created;
  }

  async touchConversation(
    userId: string,
    conversationId: string,
    title?: string | null,
  ): Promise<ConversationRecord | null> {
    await this.pool.query(
      `UPDATE admin_conversations
       SET updated_at = now(), title = COALESCE($3, title)
       WHERE id = $1 AND user_id = $2`,
      [conversationId, userId, title ?? null],
    );
    return this.getConversation(userId, conversationId);
  }

  async deleteConversation(userId: string, conversationId: string): Promise<boolean> {
    const result = await this.pool.query(
      "DELETE FROM admin_conversations WHERE id = $1 AND user_id = $2",
      [conversationId, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
