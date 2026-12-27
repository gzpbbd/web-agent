import { randomUUID } from "node:crypto";
import type { EngineModelConfig, PermissionMode, ScheduledTaskDto, UpdateScheduleInput } from "@web-agent/contracts";
import { assertTimeZone, nextCronTime } from "../domain/cron.ts";
import type { EngineStore, ScheduledTaskRecord } from "../infrastructure/persistence/store.ts";

export function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  } catch {
    return "Asia/Shanghai";
  }
}

export function toScheduledTaskDto(record: ScheduledTaskRecord): ScheduledTaskDto {
  return {
    id: record.id,
    threadId: record.threadId,
    title: record.title,
    prompt: record.prompt,
    cron: record.cron,
    timezone: record.timezone,
    enabled: record.enabled,
    nextRunAt: record.nextRunAt,
    lastRunAt: record.lastRunAt,
    lastRunId: record.lastRunId,
    createdAt: record.createdAt,
  };
}

/** Validates cron + timezone and returns the next fire time (throws a readable error). */
export function computeNextRun(cron: string, timezone: string, from: Date = new Date()): Date {
  assertTimeZone(timezone);
  const next = nextCronTime(cron, from, timezone);
  if (!next) throw new Error(`cron「${cron}」在一年内没有可触发的时间`);
  return next;
}

/**
 * Use-cases for scheduled tasks attached to a conversation. Shared by the
 * model-facing tools (schedule_create / list / update / delete) and the HTTP API.
 */
export class ScheduleService {
  constructor(private readonly store: EngineStore) {}

  async list(threadId: string): Promise<ScheduledTaskDto[]> {
    return (await this.store.listScheduledTasks(threadId)).map(toScheduledTaskDto);
  }

  async get(id: string): Promise<ScheduledTaskDto | null> {
    const task = await this.store.getScheduledTask(id);
    return task ? toScheduledTaskDto(task) : null;
  }

  async create(input: {
    threadId: string;
    title: string;
    prompt: string;
    cron: string;
    timezone?: string;
    modelConfig: EngineModelConfig;
    permissionMode: PermissionMode;
  }): Promise<ScheduledTaskDto> {
    const timezone = input.timezone?.trim() || systemTimeZone();
    const nextRunAt = computeNextRun(input.cron, timezone);
    const task = await this.store.createScheduledTask({
      id: `sch_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      threadId: input.threadId,
      title: input.title,
      prompt: input.prompt,
      cron: input.cron,
      timezone,
      nextRunAt,
      modelConfig: input.modelConfig,
      permissionMode: input.permissionMode,
    });
    return toScheduledTaskDto(task);
  }

  /** Applies a patch; cron/timezone/enable changes recompute next_run_at from now. */
  async update(id: string, patch: UpdateScheduleInput): Promise<ScheduledTaskDto | null> {
    const current = await this.store.getScheduledTask(id);
    if (!current) return null;
    const cron = patch.cron ?? current.cron;
    const timezone = patch.timezone ?? current.timezone;
    const enabled = patch.enabled ?? current.enabled;
    let nextRunAt: Date | undefined;
    if (patch.cron !== undefined || patch.timezone !== undefined || (patch.enabled === true && !current.enabled)) {
      nextRunAt = computeNextRun(cron, timezone);
    }
    const updated = await this.store.updateScheduledTask(id, {
      title: patch.title,
      prompt: patch.prompt,
      cron: patch.cron,
      timezone: patch.timezone,
      enabled: patch.enabled,
      nextRunAt,
    });
    return updated ? toScheduledTaskDto(updated) : null;
  }

  /** Deletes a task and returns its thread id (null when it did not exist). */
  remove(id: string): Promise<string | null> {
    return this.store.deleteScheduledTask(id);
  }
}