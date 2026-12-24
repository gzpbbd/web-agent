import assert from "node:assert/strict";
import { test } from "node:test";
import type { EngineStore } from "../src/infrastructure/persistence/store.ts";
import { buildMemoryTools } from "../src/infrastructure/tools/memory.ts";

function fakeStore(): EngineStore {
  const rows = new Map<string, { id: string; content: string }>();
  const store = {
    async saveMemory(_workspaceId: string, content: string) {
      const created = !rows.has(content);
      if (created) rows.set(content, { id: String(rows.size + 1), content });
      return {
        id: "x",
        workspaceId: "ws",
        content,
        sourceRunId: null,
        createdAt: "",
        updatedAt: "",
        lastUsedAt: null,
        created,
      };
    },
    async searchMemories(_workspaceId: string, query: string, limit: number) {
      return [...rows.values()]
        .filter((row) => row.content.includes(query))
        .slice(0, limit)
        .map((row) => ({
          id: row.id,
          workspaceId: "ws",
          content: row.content,
          sourceRunId: null,
          createdAt: "",
          updatedAt: "",
          lastUsedAt: null,
        }));
    },
  } as unknown as EngineStore;
  return store;
}

const ctx = {
  runId: "r1",
  threadId: "t1",
  workspaceId: "ws1",
  workspacePath: "D:/ws",
  signal: new AbortController().signal,
};

test("save_memory stores a memory and reports duplicates", async () => {
  const store = fakeStore();
  const [save] = buildMemoryTools(store);
  const first = await save!.execute({ content: " 用户喜欢乌龙茶 " }, ctx);
  assert.equal(first.ok, true);
  assert.match(first.content, /已记住/);
  const second = await save!.execute({ content: "用户喜欢乌龙茶" }, ctx);
  assert.match(second.content, /已存在/);
});

test("save_memory rejects empty and overly long content", async () => {
  const store = fakeStore();
  const [save] = buildMemoryTools(store);
  assert.equal((await save!.execute({ content: "   " }, ctx)).ok, false);
  assert.equal((await save!.execute({ content: "x".repeat(501) }, ctx)).ok, false);
});

test("search_memories returns matches and a friendly empty result", async () => {
  const store = fakeStore();
  const [save, search] = buildMemoryTools(store);
  await save!.execute({ content: "用户喜欢乌龙茶" }, ctx);
  await save!.execute({ content: "项目部署在杭州" }, ctx);
  const found = await search!.execute({ query: "乌龙" }, ctx);
  assert.match(found.content, /乌龙茶/);
  assert.doesNotMatch(found.content, /杭州/);
  const empty = await search!.execute({ query: "咖啡" }, ctx);
  assert.match(empty.content, /没有找到/);
});
