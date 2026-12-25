import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolContext } from "../src/domain/tools.ts";
import {
  buildSubagentTools,
  type SubagentPort,
} from "../src/infrastructure/tools/subagent.ts";

const ctx: ToolContext = {
  runId: "run-parent",
  threadId: "thread-parent",
  workspaceId: "ws",
  workspacePath: "D:/ws",
  signal: new AbortController().signal,
};

function fakePort(overrides: Partial<SubagentPort> = {}) {
  const calls: Array<{ agentId?: string; message?: string }> = [];
  const port: SubagentPort = {
    async spawn(input) {
      calls.push({});
      assert.equal(input.parentThreadId, "thread-parent");
      assert.equal(input.task, "做调研");
      assert.equal(input.label, "调研");
      return { agentId: "child-1", threadId: "child-1" };
    },
    async wait(agentId) {
      calls.push({ agentId });
      return { status: "completed", content: "结论：可行" };
    },
    async sendInput(agentId, message) {
      calls.push({ agentId, message });
    },
    async close(agentId) {
      calls.push({ agentId });
    },
    ...overrides,
  };
  return { port, calls };
}

test("spawn_agent forwards the parent thread and task, not the model", async () => {
  const { port, calls } = fakePort();
  const tools = buildSubagentTools(port);
  const spawn = tools.find((tool) => tool.name === "spawn_agent")!;
  const result = await spawn.execute({ task: "  做调研 ", label: " 调研 " }, ctx);
  assert.equal(result.ok, true);
  assert.match(result.content, /agentId=child-1/);
  assert.equal(calls.length, 1);
});

test("spawn_agent rejects an empty task without touching the port", async () => {
  const { port, calls } = fakePort();
  const spawn = buildSubagentTools(port).find((tool) => tool.name === "spawn_agent")!;
  const result = await spawn.execute({ task: "   " }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "INVALID_ARGS");
  assert.equal(calls.length, 0);
});

test("wait_agent returns the child's final answer and reports failure status", async () => {
  const { port } = fakePort({
    async wait(agentId) {
      return agentId === "ok"
        ? { status: "completed", content: "结论" }
        : { status: "failed", content: "", error: "模型错误" };
    },
  });
  const wait = buildSubagentTools(port).find((tool) => tool.name === "wait_agent")!;
  const ok = await wait.execute({ agentId: "ok" }, ctx);
  assert.equal(ok.ok, true);
  assert.match(ok.content, /结论/);
  const failed = await wait.execute({ agentId: "bad", timeoutMs: 5_000 }, ctx);
  assert.equal(failed.ok, false);
  assert.match(failed.content, /模型错误/);
});

test("spawn failures from the service surface as SPAWN_FAILED", async () => {
  const { port } = fakePort({
    async spawn() {
      throw new Error("已有 3 个子智能体在运行");
    },
  });
  const spawn = buildSubagentTools(port).find((tool) => tool.name === "spawn_agent")!;
  const result = await spawn.execute({ task: "x" }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "SPAWN_FAILED");
  assert.match(result.content, /上限|3 个/);
});
