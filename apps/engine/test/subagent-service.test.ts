import assert from "node:assert/strict";
import { test } from "node:test";
import { SubagentService } from "../src/application/subagent-service.ts";
import type { RunWorker } from "../src/application/run-worker.ts";
import type { EngineStore, RunRecord, ThreadRecord } from "../src/infrastructure/persistence/store.ts";

const modelConfig = {
  id: "m",
  name: "GLM",
  baseUrl: "http://x",
  apiKey: "k",
  model: "glm",
  contextWindow: 128_000,
};

function fakeWorld() {
  const threads = new Map<string, ThreadRecord>();
  const runs = new Map<string, RunRecord>();
  const events: Array<Record<string, unknown>> = [];
  const executed: string[] = [];
  const aborted: string[] = [];
  let runCounter = 0;

  threads.set("parent", {
    id: "parent",
    workspaceId: "ws",
    workspaceName: "ws",
    workspacePath: "D:/ws",
    compactionSummary: null,
    compactedThroughOrdinal: 0,
    compactionFailures: 0,
    plan: null,
    parentThreadId: null,
    agentLabel: null,
    hidden: false,
    createdAt: "0",
    updatedAt: "0",
  });
  runs.set("parent-run", {
    id: "parent-run",
    threadId: "parent",
    status: "completed",
    error: null,
    usage: null,
    modelConfig,
    permissionMode: "manual",
    createdAt: "0",
    startedAt: null,
    finishedAt: null,
  });

  const store = {
    async getThread(id: string) {
      return threads.get(id) ?? null;
    },
    async findLatestRun(threadId: string) {
      for (const run of [...runs.values()].reverse()) {
        if (run.threadId === threadId) return run;
      }
      return null;
    },
    async listThreadDevices() {
      return [
        {
          threadId: "x",
          deviceId: "dev_local",
          deviceName: "本机",
          devicePlatform: "win32",
          deviceLocal: true,
          workspaceId: "ws",
          workspaceName: "ws",
          workspacePath: "D:/ws",
          isPrimary: true,
        },
      ];
    },
    async createThread(
      id: string,
      workspace: { id: string; name: string; path: string; deviceId: string },
      options: { parentThreadId?: string | null; agentLabel?: string | null; hidden?: boolean },
    ) {
      const thread: ThreadRecord = {
        id,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        workspacePath: workspace.path,
        compactionSummary: null,
        compactedThroughOrdinal: 0,
        compactionFailures: 0,
        plan: null,
        parentThreadId: options.parentThreadId ?? null,
        agentLabel: options.agentLabel ?? null,
        hidden: options.hidden ?? false,
        createdAt: "0",
        updatedAt: "0",
      };
      threads.set(id, thread);
      return thread;
    },
    async createRunWithUserMessage(threadId: string, _content: string, mc: unknown, mode: string) {
      runCounter += 1;
      const run: RunRecord = {
        id: `run-${runCounter}`,
        threadId,
        status: "queued",
        error: null,
        usage: null,
        modelConfig: mc as RunRecord["modelConfig"],
        permissionMode: mode as RunRecord["permissionMode"],
        createdAt: "0",
        startedAt: null,
        finishedAt: null,
      };
      runs.set(run.id, run);
      return { run, userMessageId: `msg-${runCounter}` };
    },
    async startRunInProcess(runId: string) {
      const run = runs.get(runId);
      if (!run || run.status !== "queued") return null;
      run.status = "running";
      return run;
    },
    async getRun(runId: string) {
      return runs.get(runId) ?? null;
    },
    async listMessages(threadId: string) {
      void threadId;
      return [
        {
          id: "m",
          ordinal: 1,
          role: "assistant",
          content: "子智能体最终报告",
          runId: null,
          createdAt: "0",
          usage: null,
          meta: null,
        },
      ];
    },
    async appendEvent(runId: string, event: Record<string, unknown>) {
      events.push({ runId, ...event });
      return events.length;
    },
    async cancelRun(runId: string) {
      const run = runs.get(runId);
      if (!run) return { run: null, changed: false, wasRunning: false };
      const wasRunning = run.status === "running";
      run.status = "cancelled";
      return { run, changed: true, wasRunning };
    },
  } as unknown as EngineStore;

  const worker = {
    async executeInProcess(run: RunRecord) {
      executed.push(run.id);
      run.status = "completed";
    },
    abortActive(runId: string) {
      aborted.push(runId);
    },
  } as unknown as RunWorker;

  return { store, worker, threads, runs, events, executed, aborted };
}

test("spawn creates a hidden child thread inheriting model + permission mode", async () => {
  const world = fakeWorld();
  const service = new SubagentService({ ...world, leaseSeconds: 60 });
  const { agentId } = await service.spawn({ parentThreadId: "parent", task: "调研", label: "调研" });
  const child = world.threads.get(agentId)!;
  assert.equal(child.parentThreadId, "parent");
  assert.equal(child.agentLabel, "调研");
  assert.equal(child.hidden, true);
  const run = [...world.runs.values()].find((item) => item.threadId === agentId)!;
  assert.equal(run.permissionMode, "manual");
  assert.equal(run.modelConfig.model, "glm");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(world.executed, [run.id]);
  assert.ok(world.events.some((event) => event.type === "subagent.spawned"));
});

test("a child cannot spawn another child", async () => {
  const world = fakeWorld();
  world.threads.set("child", { ...world.threads.get("parent")!, id: "child", parentThreadId: "parent" });
  const service = new SubagentService({ ...world, leaseSeconds: 60 });
  await assert.rejects(
    service.spawn({ parentThreadId: "child", task: "x" }),
    /深度限制/,
  );
});

test("at most three children run at once per parent", async () => {
  const world = fakeWorld();
  world.worker = {
    async executeInProcess() {
      await new Promise((resolve) => setTimeout(resolve, 200));
    },
    abortActive() {},
  } as unknown as RunWorker;
  const service = new SubagentService({ ...world, leaseSeconds: 60 });
  await service.spawn({ parentThreadId: "parent", task: "1" });
  await service.spawn({ parentThreadId: "parent", task: "2" });
  await service.spawn({ parentThreadId: "parent", task: "3" });
  await assert.rejects(service.spawn({ parentThreadId: "parent", task: "4" }), /上限 3/);
});

test("settling the parent cancels running children but keeps finished ones addressable", async () => {
  const world = fakeWorld();
  const service = new SubagentService({ ...world, leaseSeconds: 60 });
  const first = await service.spawn({ parentThreadId: "parent", task: "1" });
  const waited = await service.wait(first.agentId, 2_000);
  assert.equal(waited.status, "completed");
  assert.match(waited.content, /最终报告/);

  world.worker = {
    async executeInProcess() {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    },
    abortActive(runId: string) {
      world.aborted.push(runId);
    },
  } as unknown as RunWorker;
  const second = await service.spawn({ parentThreadId: "parent", task: "2" });
  await service.onParentRunSettled("parent");
  assert.equal(world.aborted.length, 1);
  const running = [...world.runs.values()].find((run) => run.threadId === second.agentId)!;
  assert.equal(running.status, "cancelled");
  // The finished child is still known, so a later turn can send_input to it.
  await assert.doesNotReject(service.sendInput(first.agentId, "继续"));
});
