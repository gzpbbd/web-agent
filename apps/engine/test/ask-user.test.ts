import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolContext } from "../src/domain/tools.ts";
import type { EngineStore } from "../src/infrastructure/persistence/store.ts";
import { buildAskUserTool } from "../src/infrastructure/tools/ask-user.ts";

const ctx: ToolContext = {
  runId: "run",
  threadId: "thread",
  workspaceId: "ws",
  workspacePath: "D:/ws",
  signal: new AbortController().signal,
};

function fakeStore(answer: { status: string; reason: string | null } | "timeout", isChild = false) {
  const created: Array<{ toolName: string; args: Record<string, unknown>; risk: string }> = [];
  const events: string[] = [];
  let expired = "";
  const store = {
    async getThread() {
      return { id: "thread", parentThreadId: isChild ? "parent" : null };
    },
    async createApproval(input: { toolName: string; args: Record<string, unknown>; risk: string }) {
      created.push(input);
      return { id: "ap-1", status: "pending", reason: null };
    },
    async getApproval() {
      return answer === "timeout"
        ? { id: "ap-1", status: "pending", reason: null }
        : { id: "ap-1", status: answer.status, reason: answer.reason };
    },
    async expireApproval(id: string, reason: string) {
      expired = `${id}:${reason}`;
    },
    async appendEvent(_runId: string, event: { type: string }) {
      events.push(event.type);
      return events.length;
    },
    async recordAudit() {},
  } as unknown as EngineStore;
  return { store, created, events, expired: () => expired };
}

test("ask_user stores the question as a pending approval and returns the answer", async () => {
  const world = fakeStore({ status: "approved", reason: "用方案 B" });
  const tool = buildAskUserTool(world.store, { timeoutMs: 2_000, pollMs: 10 });
  const result = await tool.execute({ question: "选 A 还是 B？", options: ["A", "B"] }, ctx);
  assert.equal(result.ok, true);
  assert.match(result.content, /用方案 B/);
  assert.equal(world.created[0]!.toolName, "ask_user");
  assert.equal(world.created[0]!.risk, "question");
  assert.deepEqual(world.created[0]!.args, { question: "选 A 还是 B？", options: ["A", "B"] });
  assert.deepEqual(world.events, ["approval.requested", "approval.decided"]);
});

test("a skipped question is not an error; the agent is told to continue with assumptions", async () => {
  const world = fakeStore({ status: "denied", reason: null });
  const tool = buildAskUserTool(world.store, { timeoutMs: 2_000, pollMs: 10 });
  const result = await tool.execute({ question: "?" }, ctx);
  assert.equal(result.ok, true);
  assert.match(result.content, /跳过/);
});

test("ask_user times out and expires the pending row", async () => {
  const world = fakeStore("timeout");
  const tool = buildAskUserTool(world.store, { timeoutMs: 60, pollMs: 20 });
  const result = await tool.execute({ question: "?" }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "ASK_USER_TIMEOUT");
  assert.match(world.expired(), /提问超时/);
});

test("subagents cannot ask the user", async () => {
  const world = fakeStore({ status: "approved", reason: "x" }, true);
  const tool = buildAskUserTool(world.store, { timeoutMs: 2_000, pollMs: 10 });
  const result = await tool.execute({ question: "?" }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "ASK_USER_FORBIDDEN");
  assert.equal(world.created.length, 0);
});
