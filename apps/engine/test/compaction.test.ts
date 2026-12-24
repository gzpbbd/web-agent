import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendToolEvidence,
  buildCompactionMessages,
  estimateTokens,
  planCompaction,
  type CompactionMessage,
} from "../src/domain/compaction.ts";
import { buildSystemPrompt } from "../src/domain/system-prompt.ts";

function message(
  ordinal: number,
  role: "user" | "assistant",
  content: string,
): CompactionMessage {
  return { ordinal, role, content };
}

test("estimateTokens charges CJK text more than ASCII and counts message overhead", () => {
  const ascii = estimateTokens([{ role: "user", content: "a".repeat(400) }]);
  const cjk = estimateTokens([{ role: "user", content: "字".repeat(400) }]);
  assert.ok(cjk > ascii * 2, `expected CJK estimate ${cjk} to exceed ASCII ${ascii}`);
  assert.ok(estimateTokens([{ role: "user", content: "" }]) >= 4);
});

test("planCompaction returns null below the threshold", () => {
  const messages = [
    message(1, "user", "hi"),
    message(2, "assistant", "hello"),
    message(3, "user", "next"),
  ];
  assert.equal(
    planCompaction(messages, {
      thresholdTokens: 10_000,
      retainMessages: 1,
      compactedThroughOrdinal: 0,
    }),
    null,
  );
});

test("planCompaction summarizes answered history and keeps the recent tail and current prompt", () => {
  const messages = [
    message(1, "user", "u1"),
    message(2, "assistant", "a1"),
    message(3, "user", "u2"),
    message(4, "assistant", "a2"),
    message(5, "user", "u3"),
    message(6, "assistant", "a3"),
    message(7, "user", "u4"),
    message(8, "assistant", "a4"),
    message(9, "user", "current"),
  ];
  const plan = planCompaction(messages, {
    thresholdTokens: 1,
    retainMessages: 2,
    compactedThroughOrdinal: 0,
  });
  assert.ok(plan);
  assert.deepEqual(plan.toCompact.map((m) => m.ordinal), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(plan.retained.map((m) => m.ordinal), [7, 8]);
  assert.equal(plan.throughOrdinal, 6);
});

test("planCompaction ignores already compacted ordinals", () => {
  const messages = [
    message(1, "user", "u1"),
    message(2, "assistant", "a1"),
    message(3, "user", "u2"),
    message(4, "assistant", "a2"),
    message(5, "user", "current"),
  ];
  const plan = planCompaction(messages, {
    thresholdTokens: 1,
    retainMessages: 0,
    compactedThroughOrdinal: 2,
  });
  assert.ok(plan);
  assert.deepEqual(plan.toCompact.map((m) => m.ordinal), [3, 4]);
  assert.equal(plan.throughOrdinal, 4);
});

test("planCompaction never splits a user/assistant turn", () => {
  const messages = [
    message(1, "user", "u1"),
    message(2, "assistant", "a1"),
    message(3, "user", "current"),
  ];
  assert.equal(
    planCompaction(messages, {
      thresholdTokens: 1,
      retainMessages: 1,
      compactedThroughOrdinal: 0,
    }),
    null,
  );
});

test("planCompaction does nothing without an answered assistant message", () => {
  const messages = [message(1, "user", "hello"), message(2, "user", "again")];
  assert.equal(
    planCompaction(messages, {
      thresholdTokens: 1,
      retainMessages: 0,
      compactedThroughOrdinal: 0,
    }),
    null,
  );
});

test("buildCompactionMessages replays the span and appends the instruction", () => {
  const messages = buildCompactionMessages({
    systemPrompt: "sys",
    previousSummary: "old summary",
    toCompact: [message(1, "user", "u1"), message(2, "assistant", "a1")],
  });
  assert.equal(messages[0]!.role, "system");
  assert.equal(messages[1]!.role, "user");
  assert.equal(messages[2]!.role, "assistant");
  assert.match(messages[3]!.content, /previous-summary/);
  assert.match(messages[3]!.content, /CONTEXT CHECKPOINT COMPACTION/);
});

test("buildSystemPrompt injects compaction summary and memories", () => {
  const prompt = buildSystemPrompt({
    workspacePath: "D:/ws",
    platform: "win32",
    conversationSummary: "we were building X",
    memories: ["用户喜欢乌龙茶"],
  });
  assert.match(prompt, /<compacted-summary>/);
  assert.match(prompt, /we were building X/);
  assert.match(prompt, /长期记忆/);
  assert.match(prompt, /乌龙茶/);
});

test("appendToolEvidence records tool outcomes for the summarizer", () => {
  const content = appendToolEvidence("done", [
    { name: "write_file", ok: true, resultPreview: "已写入 hello.txt" },
    { name: "run_shell", ok: false, resultPreview: "exit 1" },
  ]);
  assert.match(content, /write_file ok: 已写入 hello\.txt/);
  assert.match(content, /run_shell failed: exit 1/);
  assert.equal(appendToolEvidence("plain", undefined), "plain");
  assert.equal(appendToolEvidence("plain", []), "plain");
});
