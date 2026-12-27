import assert from "node:assert/strict";
import { test } from "node:test";
import { ScheduleRunner } from "../src/application/schedule-runner.ts";
import { ScheduleService } from "../src/application/schedule-service.ts";
import { nextCronTime } from "../src/domain/cron.ts";
import type { ToolContext } from "../src/domain/tools.ts";
import type { EngineStore, RunRecord, ScheduledTaskRecord } from "../src/infrastructure/persistence/store.ts";
import { ThreadBusyError } from "../src/infrastructure/persistence/store.ts";
import { buildScheduleTools } from "../src/infrastructure/tools/schedule.ts";

const modelConfig = {
  id: "m",
  name: "GLM",
  baseUrl: "http://x",
  apiKey: "sk-test",
  model: "glm-5.4",
  contextWindow: 128_000,
};

function fakeWorld() {
  const tasks = new Map<string, ScheduledTaskRecord>();
  const runs: RunRecord[] = [];
  const threads = new Set(["thread-1"]);
  let busy = false;

  const store = {
    async getRun(runId: string) {
      return {
        id: runId,
        threadId: "thread-1",
        status: "running",
        error: null,
        usage: null,
        modelConfig,
        permissionMode: "auto",
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
      } satisfies RunRecord;
    },
    async getThread(threadId: string) {
      return threads.has(threadId) ? { id: threadId } : null;
    },
    async createScheduledTask(input: {
      id: string;
      threadId: string;
      title: string;
      prompt: string;
      cron: string;
      timezone: string;
      nextRunAt: Date;
      modelConfig: typeof modelConfig;
      permissionMode: "auto" | "manual" | "full-access";
    }) {
      const record: ScheduledTaskRecord = {
        id: input.id,
        threadId: input.threadId,
        title: input.title,
        prompt: input.prompt,
        cron: input.cron,
        timezone: input.timezone,
        enabled: true,
        nextRunAt: input.nextRunAt.toISOString(),
        lastRunAt: null,
        lastRunId: null,
        modelConfig: input.modelConfig,
        permissionMode: input.permissionMode,
        createdAt: new Date().toISOString(),
      };
      tasks.set(record.id, record);
      return record;
    },
    async listScheduledTasks(threadId: string) {
      return [...tasks.values()].filter((task) => task.threadId === threadId);
    },
    async getScheduledTask(id: string) {
      return tasks.get(id) ?? null;
    },
    async updateScheduledTask(
      id: string,
      patch: { title?: string; prompt?: string; cron?: string; timezone?: string; enabled?: boolean; nextRunAt?: Date },
    ) {
      const current = tasks.get(id);
      if (!current) return null;
      const next: ScheduledTaskRecord = {
        ...current,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
        ...(patch.cron !== undefined ? { cron: patch.cron } : {}),
        ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.nextRunAt !== undefined ? { nextRunAt: patch.nextRunAt.toISOString() } : {}),
      };
      tasks.set(id, next);
      return next;
    },
    async deleteScheduledTask(id: string) {
      const current = tasks.get(id);
      tasks.delete(id);
      return current?.threadId ?? null;
    },
    async listDueScheduledTasks() {
      const now = Date.now();
      return [...tasks.values()].filter((task) => task.enabled && Date.parse(task.nextRunAt) <= now);
    },
    async claimScheduledTask(id: string, expected: string) {
      const current = tasks.get(id);
      if (!current || !current.enabled || current.nextRunAt !== expected) return null;
      tasks.set(id, { ...current, nextRunAt: new Date(Date.now() + 3600_000).toISOString() });
      return { ...current, nextRunAt: new Date(Date.now() + 3600_000).toISOString() };
    },
    async markScheduledTaskRun(id: string, nextRunAt: Date, runId: string | null) {
      const current = tasks.get(id);
      if (current) {
        tasks.set(id, {
          ...current,
          nextRunAt: nextRunAt.toISOString(),
          lastRunAt: new Date().toISOString(),
          lastRunId: runId,
        });
      }
    },
    async createRunWithUserMessage(threadId: string, content: string, mc: typeof modelConfig, mode: string) {
      if (busy) throw new ThreadBusyError();
      const run: RunRecord = {
        id: `run-${runs.length + 1}`,
        threadId,
        status: "queued",
        error: null,
        usage: null,
        modelConfig: mc,
        permissionMode: mode as RunRecord["permissionMode"],
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
      };
      runs.push(run);
      return { run, userMessageId: "m1" };
    },
  } as unknown as EngineStore;

  return { store, tasks, runs, setBusy: (value: boolean) => (busy = value) };
}

const ctx: ToolContext = {
  runId: "run-1",
  threadId: "thread-1",
  workspaceId: "ws",
  workspacePath: "D:/ws",
  signal: new AbortController().signal,
};

test("schedule_create validates cron and stores the task with the run's model snapshot", async () => {
  const world = fakeWorld();
  const service = new ScheduleService(world.store);
  const tools = buildScheduleTools(world.store, service);
  const create = tools.find((tool) => tool.name === "schedule_create")!;

  const bad = await create.execute({ title: "x", prompt: "y", cron: "not a cron" }, ctx);
  assert.equal(bad.ok, false);
  assert.equal(bad.error?.code, "INVALID_ARGS");

  const ok = await create.execute(
    { title: "每日汇总", prompt: "汇总今天的改动", cron: "0 9 * * 1-5", timezone: "Asia/Shanghai" },
    ctx,
  );
  assert.equal(ok.ok, true);
  assert.match(ok.content, /下次触发/);
  const task = [...world.tasks.values()][0]!;
  assert.equal(task.threadId, "thread-1");
  assert.equal(task.cron, "0 9 * * 1-5");
  assert.equal(task.modelConfig.apiKey, "sk-test");
  assert.equal(task.permissionMode, "auto");
  assert.ok(Date.parse(task.nextRunAt) > Date.now());
});

test("schedule_list / update / delete stay scoped to the current conversation", async () => {
  const world = fakeWorld();
  const service = new ScheduleService(world.store);
  const tools = buildScheduleTools(world.store, service);
  const create = tools.find((tool) => tool.name === "schedule_create")!;
  const list = tools.find((tool) => tool.name === "schedule_list")!;
  const update = tools.find((tool) => tool.name === "schedule_update")!;
  const remove = tools.find((tool) => tool.name === "schedule_delete")!;

  await create.execute({ title: "任务 A", prompt: "p", cron: "*/5 * * * *" }, ctx);
  const id = [...world.tasks.keys()][0]!;

  const listed = await list.execute({}, ctx);
  assert.match(listed.content, /任务 A/);
  assert.match(listed.content, /\*\/5 \* \* \* \*/);

  // other thread cannot touch this task
  const foreign = await update.execute({ id, enabled: false }, { ...ctx, threadId: "thread-other" });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error?.code, "SCHEDULE_NOT_FOUND");

  const paused = await update.execute({ id, enabled: false }, ctx);
  assert.equal(paused.ok, true);
  assert.equal(world.tasks.get(id)!.enabled, false);

  const deleted = await remove.execute({ id }, ctx);
  assert.equal(deleted.ok, true);
  assert.equal(world.tasks.size, 0);
});

test("ScheduleRunner fires due tasks into the same thread and reschedules them", async () => {
  const world = fakeWorld();
  const service = new ScheduleService(world.store);
  const created = await service.create({
    threadId: "thread-1",
    title: "每天打招呼",
    prompt: "说早安",
    cron: "* * * * *",
    timezone: "UTC",
    modelConfig,
    permissionMode: "auto",
  });
  // make the task due now
  world.tasks.set(created.id, { ...world.tasks.get(created.id)!, nextRunAt: new Date(Date.now() - 1000).toISOString() });

  let woke = 0;
  const runner = new ScheduleRunner({
    store: world.store,
    worker: { wake: () => (woke += 1) } as unknown as import("../src/application/run-worker.ts").RunWorker,
  });

  const first = await runner.tick();
  assert.equal(first, 1);
  assert.equal(world.runs.length, 1);
  assert.equal(world.runs[0]!.threadId, "thread-1");
  assert.equal(woke, 1);
  const task = world.tasks.get(created.id)!;
  assert.equal(task.lastRunId, "run-1");
  assert.ok(Date.parse(task.nextRunAt) > Date.now());
  const expectedNext = nextCronTime("* * * * *", new Date(Date.parse(task.lastRunAt!)), "UTC")!;
  assert.equal(task.nextRunAt, expectedNext.toISOString());

  // not due any more → second tick does nothing
  assert.equal(await runner.tick(), 0);
  assert.equal(world.runs.length, 1);
});

test("ScheduleRunner retries in a minute when the thread is busy", async () => {
  const world = fakeWorld();
  const service = new ScheduleService(world.store);
  const created = await service.create({
    threadId: "thread-1",
    title: "忙时任务",
    prompt: "p",
    cron: "* * * * *",
    timezone: "UTC",
    modelConfig,
    permissionMode: "auto",
  });
  world.tasks.set(created.id, { ...world.tasks.get(created.id)!, nextRunAt: new Date(Date.now() - 1000).toISOString() });
  world.setBusy(true);
  const runner = new ScheduleRunner({
    store: world.store,
    worker: { wake: () => undefined } as unknown as import("../src/application/run-worker.ts").RunWorker,
  });
  assert.equal(await runner.tick(), 0);
  const task = world.tasks.get(created.id)!;
  assert.equal(task.lastRunId, null);
  const gap = Date.parse(task.nextRunAt) - Date.now();
  assert.ok(gap > 30_000 && gap <= 61_000, `retry gap ${gap}`);
});