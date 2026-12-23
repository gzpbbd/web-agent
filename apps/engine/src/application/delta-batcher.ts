export interface DeltaBatcherOptions {
  intervalMs: number;
  maxChars: number;
  write: (delta: string) => Promise<unknown>;
}

/**
 * Coalesces streaming text deltas into fewer, larger `message.delta` events.
 *
 * The model stream emits one `text_delta` per token chunk. Writing each chunk
 * as its own event row costs one DB round trip and one row per few characters.
 * The batcher keeps the SSE contract (ordered `message.delta` events that can
 * be replayed by id) while cutting both.
 *
 * Ordering is guaranteed by a promise chain: `flush()` awaits every queued
 * write before returning, so a tool event or terminal event can never overtake
 * text that was emitted before it.
 */
export class DeltaBatcher {
  private buffer = "";
  private timer: NodeJS.Timeout | null = null;
  private writes: Promise<void> = Promise.resolve();
  private failed = false;
  private failure: unknown;

  constructor(private readonly options: DeltaBatcherOptions) {}

  push(delta: string): Promise<void> {
    if (!delta) return Promise.resolve();
    this.buffer += delta;
    if (this.buffer.length >= this.options.maxChars) return this.flush();
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        // A background failure is stored and rethrown by the next awaited
        // flush; the run must not keep streaming after a lost write.
        void this.flush().catch(() => undefined);
      }, this.options.intervalMs);
      this.timer.unref?.();
    }
    return Promise.resolve();
  }

  async flush(): Promise<void> {
    this.clearTimer();
    if (this.buffer) {
      const delta = this.buffer;
      this.buffer = "";
      this.writes = this.writes
        .then(async () => {
          await this.options.write(delta);
        })
        .catch((error: unknown) => {
          this.failed = true;
          this.failure = error;
        });
    }
    await this.writes;
    if (this.failed) throw this.failure;
  }

  async dispose(): Promise<void> {
    this.clearTimer();
    this.buffer = "";
    // A timer flush may already be in flight; let it finish before the worker
    // releases the run so no delta can land after a terminal event.
    await this.writes.catch(() => undefined);
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
