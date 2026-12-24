import { randomUUID } from "node:crypto";
import type {
  ActiveRunDto,
  AssistantMeta,
  EngineModelConfig,
  MessageDto,
  RunDto,
  RunEvent,
  RunStatus,
  ThreadMessagesDto,
  TokenUsage,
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

export interface ThreadRecord {
  id: string;
  workspaceId: string;
  workspaceName: string;
  workspacePath: string;
  compactionSummary: string | null;
  compactedThroughOrdinal: number;
  createdAt: string;
  updatedAt: string;
}

export interface RunRecord {
  id: string;
  threadId: string;
  status: RunStatus;
  error: string | null;
  usage: TokenUsage | null;
  modelConfig: EngineModelConfig;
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
  created_at: Date;
  updated_at: Date;
}

interface RunRow {
  id: string;
  thread_id: string;
  status: RunStatus;
  error: string | null;
  usage: TokenUsage | null;
  model_config: EngineModelConfig;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

interface MessageRow {
  id: string;
  ordinal: string;
  role: "user" | "assistant";
  content: string;
  run_id: string | null;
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

interface MemoryRow {
  id: string;
  workspace_id: string;
  content: string;
  source_run_id: string | null;
  created_at: Date;
  updated_at: Date;
  last_used_at: Date | null;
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
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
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

  async createThread(id: string, workspace: WorkspaceSnapshot): Promise<ThreadRecord> {
    const result = await this.pool.query<ThreadRow>(
      `INSERT INTO engine_threads (id, workspace_id, workspace_name, workspace_path)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [id, workspace.id, workspace.name, workspace.path],
    );
    return toThreadRecord(result.rows[0]!);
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

  /* ----------------------------- messages --------------------------- */

  async listThreadMessages(threadId: string): Promise<ThreadMessagesDto | null> {
    const thread = await this.getThread(threadId);
    if (!thread) return null;
    const [messages, activeRun] = await Promise.all([
      this.listMessages(threadId),
      this.findActiveRun(threadId),
    ]);
    return {
      messages,
      activeRun: activeRun ? { id: activeRun.id, status: activeRun.status } : null,
    };
  }

  async listMessages(threadId: string): Promise<MessageDto[]> {
    const result = await this.pool.query<MessageRow>(
      `SELECT id, ordinal, role, content, run_id, usage, meta, created_at
       FROM engine_messages
       WHERE thread_id = $1
       ORDER BY ordinal ASC`,
      [threadId],
    );
    return result.rows.map(toMessageDto);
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
           updated_at = now()
       WHERE id = $1`,
      [threadId, summary, throughOrdinal],
    );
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
        `INSERT INTO engine_runs (id, thread_id, status, model_config)
         VALUES ($1, $2, 'queued', $3::jsonb)
         RETURNING *`,
        [runId, threadId, JSON.stringify(modelConfig)],
      );
      await client.query(
        `INSERT INTO engine_messages (id, thread_id, role, content, run_id)
         VALUES ($1, $2, 'user', $3, $4)`,
        [userMessageId, threadId, content, runId],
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

  /** Atomically claims the oldest queued run for this engine process. */
  async claimNextRun(): Promise<RunRecord | null> {
    const result = await this.pool.query<RunRow>(
      `UPDATE engine_runs AS run
       SET status = 'running', started_at = now()
       WHERE run.id = (
         SELECT id FROM engine_runs
         WHERE status = 'queued'
         ORDER BY created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING run.*`,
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
}

export type { ActiveRunDto };
