import type { DbPool } from "@web-agent/database";

export interface HttpLogEntry {
  kind?: string;
  runId?: string | null;
  threadId?: string | null;
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  requestBody: string | null;
  responseStatus?: number | null;
  responseHeaders?: Record<string, string> | null;
  responseBody?: string | null;
  durationMs?: number | null;
  truncated?: boolean;
  error?: string | null;
}

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
]);

/** Returns a copy of `headers` with credential-bearing values masked. */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    result[key] = SENSITIVE_HEADERS.has(key.toLowerCase()) ? "[redacted]" : value;
  }
  return result;
}

export interface TruncatedText {
  text: string;
  truncated: boolean;
}

/** Keeps at most `maxChars` characters and reports whether the text was cut. */
export function truncateBody(text: string, maxChars: number): TruncatedText {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}

export interface HttpLogRecorderOptions {
  pool: DbPool;
  enabled: boolean;
  maxBodyChars: number;
  queueLimit?: number;
  flushIntervalMs?: number;
  batchSize?: number;
}

/**
 * Bounded, asynchronous writer for `infra_http_logs`.
 *
 * `record()` is synchronous and never throws: the model call must not wait on
 * logging. Entries are flushed in batches on a short timer (or immediately
 * when a batch fills). If the database is slow or down, the queue is bounded
 * and the oldest entries are dropped instead of growing without limit.
 */
export class HttpLogRecorder {
  private readonly enabled: boolean;
  private readonly maxBodyChars: number;
  private readonly queueLimit: number;
  private readonly flushIntervalMs: number;
  private readonly batchSize: number;
  private readonly queue: HttpLogEntry[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private dropped = 0;
  private written = 0;

  constructor(private readonly options: HttpLogRecorderOptions) {
    this.enabled = options.enabled;
    this.maxBodyChars = options.maxBodyChars;
    this.queueLimit = options.queueLimit ?? 200;
    this.flushIntervalMs = options.flushIntervalMs ?? 200;
    this.batchSize = options.batchSize ?? 20;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get bodyLimit(): number {
    return this.maxBodyChars;
  }

  get stats(): { written: number; dropped: number; queued: number } {
    return { written: this.written, dropped: this.dropped, queued: this.queue.length };
  }

  record(entry: HttpLogEntry): void {
    if (!this.enabled) return;
    if (this.queue.length >= this.queueLimit) {
      this.queue.shift();
      this.dropped += 1;
    }
    this.queue.push(entry);
    if (this.queue.length >= this.batchSize) {
      void this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.flushIntervalMs);
      this.timer.unref?.();
    }
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.flushQueue().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  /** Deletes logs older than `retentionDays`; returns the number removed. */
  async prune(retentionDays: number): Promise<number> {
    if (!this.enabled || retentionDays <= 0) return 0;
    const result = await this.options.pool.query(
      `DELETE FROM infra_http_logs
       WHERE created_at < now() - ($1::int * interval '1 day')`,
      [retentionDays],
    );
    return result.rowCount ?? 0;
  }

  private async flushQueue(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, 100);
      try {
        await this.insertBatch(batch);
        this.written += batch.length;
      } catch (error) {
        // Logging must never take the engine down; drop the batch and move on.
        console.error("[http-log] insert failed, dropping batch:", error);
      }
    }
  }

  private async insertBatch(batch: HttpLogEntry[]): Promise<void> {
    const columnsPerRow = 13;
    const placeholders: string[] = [];
    const values: unknown[] = [];
    for (const [index, entry] of batch.entries()) {
      const base = index * columnsPerRow;
      placeholders.push(
        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}::jsonb, ` +
          `$${base + 7}, $${base + 8}, $${base + 9}::jsonb, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13})`,
      );
      values.push(
        entry.kind ?? "llm",
        entry.runId ?? null,
        entry.threadId ?? null,
        entry.method,
        entry.url,
        JSON.stringify(entry.requestHeaders ?? {}),
        entry.requestBody ?? null,
        entry.responseStatus ?? null,
        entry.responseHeaders ? JSON.stringify(entry.responseHeaders) : null,
        entry.responseBody ?? null,
        entry.durationMs ?? null,
        entry.truncated ?? false,
        entry.error ?? null,
      );
    }
    await this.options.pool.query(
      `INSERT INTO infra_http_logs
         (kind, run_id, thread_id, method, url, request_headers, request_body,
          response_status, response_headers, response_body, duration_ms, truncated, error)
       VALUES ${placeholders.join(", ")}`,
      values,
    );
  }
}
