import assert from "node:assert/strict";
import { test } from "node:test";
import type { UserQuestionAnswer, UserQuestionItem } from "@web-agent/contracts";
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

function fakeStore(
  world: { state: "pending" | "answered" | "skipped" | "expired"; answers?: UserQuestionAnswer[] | null },
  isChild = false,
) {
  const created: Array<{ questions: UserQuestionItem[] }> = [];
  const events: Array<Record<string, unknown>> = [];
  const audits: Array<{ action: string; decision: string }> = [];
  const expired: string[] = [];
  let stored: UserQuestionItem[] = [];
  const store = {
    async getThread() {
      return { id: "thread", parentThreadId: isChild ? "parent" : null };
    },
    async createUserQuestion(input: { questions: UserQuestionItem[] }) {
      created.push(input);
      stored = input.questions;
      return { id: "uq-1", status: "pending", questions: input.questions, answers: null };
    },
    async getUserQuestion() {
      return { id: "uq-1", status: world.state, questions: stored, answers: world.answers ?? null };
    },
    async expireUserQuestion(id: string, reason: string) {
      expired.push(`${id}:${reason}`);
    },
    async appendEvent(_runId: string, event: Record<string, unknown>) {
      events.push(event);
      return events.length;
    },
    async recordAudit(input: { action: string; decision: string }) {
      audits.push(input);
    },
  } as unknown as EngineStore;
  return { store, created, events, audits, expired };
}

const cuisineQuestion = {
  id: "cuisine",
  header: "口味",
  question: "你最喜欢吃什么？",
  options: [
    { label: "川湘辣味", description: "火锅、麻辣香锅" },
    { label: "清淡粤式" },
  ],
};

test("ask_user stores structured questions and returns the formatted answer", async () => {
  const world = fakeStore({
    state: "answered",
    answers: [{ id: "cuisine", selected: ["川湘辣味"], custom: "不吃香菜" }],
  });
  const tool = buildAskUserTool(world.store, { timeoutMs: 2_000, pollMs: 10 });
  const result = await tool.execute({ questions: [cuisineQuestion] }, ctx);

  assert.equal(result.ok, true);
  assert.match(result.content, /口味：川湘辣味（补充：不吃香菜）/);
  assert.deepEqual(world.created[0]!.questions, [
    {
      id: "cuisine",
      header: "口味",
      question: "你最喜欢吃什么？",
      options: [{ label: "川湘辣味", description: "火锅、麻辣香锅" }, { label: "清淡粤式" }],
    },
  ]);
  assert.deepEqual(
    world.events.map((event) => event.type),
    ["question.requested", "question.answered"],
  );
  assert.deepEqual(
    world.audits.map((audit) => `${audit.action}:${audit.decision}`),
    ["ask_user:ask", "ask_user.answered:answered"],
  );
});

test("options accept plain strings, dedupe labels and honor multi_select", async () => {
  const world = fakeStore({ state: "answered", answers: [{ id: "q1", selected: ["A", "B"] }] });
  const tool = buildAskUserTool(world.store, { timeoutMs: 2_000, pollMs: 10 });
  const result = await tool.execute(
    { questions: [{ question: "要哪些？", options: ["A", "B", "A"], multi_select: true }] },
    ctx,
  );

  assert.equal(result.ok, true);
  assert.deepEqual(world.created[0]!.questions[0], {
    id: "q1",
    question: "要哪些？",
    options: [{ label: "A" }, { label: "B" }],
    multiSelect: true,
  });
  assert.match(result.content, /要哪些？：A、B/);
});

test("a skipped question is not an error; the agent is told to continue with assumptions", async () => {
  const world = fakeStore({ state: "skipped" });
  const tool = buildAskUserTool(world.store, { timeoutMs: 2_000, pollMs: 10 });
  const result = await tool.execute({ questions: [cuisineQuestion] }, ctx);

  assert.equal(result.ok, true);
  assert.match(result.content, /跳过/);
  assert.deepEqual(
    world.events.map((event) => event.type),
    ["question.requested", "question.skipped"],
  );
  assert.equal(world.audits[1]!.decision, "skipped");
});

test("answers without any selection or custom text count as skipped", async () => {
  const world = fakeStore({ state: "answered", answers: [{ id: "cuisine", selected: [], custom: "   " }] });
  const tool = buildAskUserTool(world.store, { timeoutMs: 2_000, pollMs: 10 });
  const result = await tool.execute({ questions: [cuisineQuestion] }, ctx);

  assert.equal(result.ok, true);
  assert.match(result.content, /跳过/);
  assert.ok(world.events.some((event) => event.type === "question.skipped"));
});

test("partial answers name the unanswered questions as skipped", async () => {
  const world = fakeStore({
    state: "answered",
    answers: [{ id: "q1", selected: ["A"] }],
  });
  const tool = buildAskUserTool(world.store, { timeoutMs: 2_000, pollMs: 10 });
  const result = await tool.execute(
    { questions: [{ id: "q1", question: "第一题", options: ["A", "B"] }, { id: "q2", question: "第二题" }] },
    ctx,
  );

  assert.equal(result.ok, true);
  assert.match(result.content, /第一题：A/);
  assert.match(result.content, /第二题：未回答（用户跳过）/);
});

test("ask_user times out and expires the pending row", async () => {
  const world = fakeStore({ state: "pending" });
  const tool = buildAskUserTool(world.store, { timeoutMs: 60, pollMs: 20 });
  const result = await tool.execute({ questions: [cuisineQuestion] }, ctx);

  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "ASK_USER_TIMEOUT");
  assert.deepEqual(world.expired, ["uq-1:提问超时"]);
  const expiredEvent = world.events.find((event) => event.type === "question.expired");
  assert.equal(expiredEvent?.reason, "提问超时");
});

test("invalid questions are rejected before anything is stored", async () => {
  const world = fakeStore({ state: "answered", answers: [] });
  const tool = buildAskUserTool(world.store, { timeoutMs: 2_000, pollMs: 10 });

  for (const args of [
    { questions: [] },
    { questions: [{ id: "a" }, { id: "b", question: "x" }, { id: "c", question: "y" }, { id: "d", question: "z" }] },
    { questions: [{ question: " " }] },
    { questions: [{ id: "same", question: "a" }, { id: "same", question: "b" }] },
  ]) {
    const result = await tool.execute(args as Record<string, unknown>, ctx);
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "INVALID_ARGS");
  }
  assert.equal(world.created.length, 0);
});

test("subagents cannot ask the user", async () => {
  const world = fakeStore({ state: "answered", answers: [{ id: "q1", selected: ["x"] }] }, true);
  const tool = buildAskUserTool(world.store, { timeoutMs: 2_000, pollMs: 10 });
  const result = await tool.execute({ questions: [{ question: "?" }] }, ctx);

  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "ASK_USER_FORBIDDEN");
  assert.equal(world.created.length, 0);
});
