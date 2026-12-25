import assert from "node:assert/strict";
import { test } from "node:test";
import type { TodoItem } from "@web-agent/contracts";
import type { EngineStore } from "../src/infrastructure/persistence/store.ts";
import { buildTodoTools } from "../src/infrastructure/tools/todo.ts";

function fakeStore() {
  const saved: TodoItem[][] = [];
  const store = {
    async updateThreadPlan(_threadId: string, todos: TodoItem[]) {
      saved.push(todos);
    },
  } as unknown as EngineStore;
  return { store, saved };
}

const ctx = {
  runId: "r",
  threadId: "t",
  workspaceId: "ws",
  workspacePath: "D:/ws",
  signal: new AbortController().signal,
};

test("todo_write validates and persists the plan", async () => {
  const { store, saved } = fakeStore();
  const [todo] = buildTodoTools(store);
  const result = await todo!.execute(
    {
      todos: [
        { content: "读取文件", status: "completed" },
        { content: "修改实现", status: "in_progress" },
        { content: "运行测试", status: "pending" },
      ],
    },
    ctx,
  );
  assert.equal(result.ok, true);
  assert.match(result.content, /3 项/);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.length, 3);
});

test("todo_write rejects invalid status", async () => {
  const { store } = fakeStore();
  const [todo] = buildTodoTools(store);
  const result = await todo!.execute(
    { todos: [{ content: "x", status: "done" }] },
    ctx,
  );
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "INVALID_ARGS");
});
