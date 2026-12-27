import { nextCronTime } from "../domain/cron.ts";
import { ThreadBusyError } from "../infrastructure/persistence/store.ts";
import type { EngineStore, ScheduledTaskRecord } from "../infrastructure/persistence/store.ts";
import type { RunWorker } from "./run-worker.ts";

export interface ScheduleRunnerOptions {
  store: EngineStore;
  worker: RunWorker;
  intervalMs?: number;
  now?: () => Date;
}

const FAR_FUTURE_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Fires due scheduled tasks. A task belongs to a conversation: when it is due
 * the runner posts a `[定时任务]` user message into that thread and creates a
 * normal queued run (with the model / permission snapshot stored on the task),
 * so the result shows up in the same conversation like any other turn.
 *
 * Ticking is idempotent: due rows are claimed with an optimistic update on
 * next_run_at, so two engine instances never fire the same occurrence.
 */
export class ScheduleRunner {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private readonly intervalMs: number;
  private readonly now: () => Date;

  constructor(private readonly options: ScheduleRunnerOptions) {
    this.intervalMs = options.intervalMs ?? 15_000;
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    void this.tick().catch((error) => console.error("[scheduler] tick failed:", error));
    this.timer = setInterval(() => {
      void this.tick().catch((error) => console.error("[scheduler] tick failed:", error));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Runs one scheduling pass; returns how many runs were created. */
  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    try {
      const now = this.now();
      const due = await this.options.store.listDueScheduledTasks(20);
      let created = 0;
      for (const task of due) {
        const claimed = await this.options.store.claimScheduledTask(task.id, task.nextRunAt);
        if (!claimed) continue;
        created += await this.fire(task, now) ? 1 : 0;
      }
      return created;
    } finally {
      this.ticking = false;
    }
  }

  private nextAfter(task: ScheduledTaskRecord, now: Date): Date | null {
    try {
      const from = new Date(Math.max(now.getTime(), Date.parse(task.nextRunAt)));
      return nextCronTime(task.cron, from, task.timezone);
    } catch {
      return null;
    }
  }

  private async fire(task: ScheduledTaskRecord, now: Date): Promise<boolean> {
    const { store, worker } = this.options;
    const next = this.nextAfter(task, now) ?? new Date(now.getTime() + FAR_FUTURE_MS);
    try {
      const thread = await store.getThread(task.threadId);
      if (!thread) {
        await store.updateScheduledTask(task.id, { enabled: false });
        return false;
      }
      const content = `[定时任务] ${task.title}\n\n${task.prompt}`;
      const { run } = await store.createRunWithUserMessage(
        task.threadId,
        content,
        task.modelConfig,
        task.permissionMode,
      );
      await store.markScheduledTaskRun(task.id, next, run.id);
      worker.wake();
      console.log(`[scheduler] task ${task.id} (${task.title}) → run ${run.id} in thread ${task.threadId}`);
      return true;
    } catch (error) {
      if (error instanceof ThreadBusyError) {
        // The conversation is mid-run right now: retry in a minute.
        await store.markScheduledTaskRun(task.id, new Date(now.getTime() + 60_000), null);
        return false;
      }
      console.error(`[scheduler] task ${task.id} failed:`, error);
      await store.markScheduledTaskRun(task.id, next, null).catch(() => undefined);
      return false;
    }
  }
}