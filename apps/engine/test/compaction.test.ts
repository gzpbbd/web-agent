import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCompactionMessages,
  estimateTokens,
  planCompaction,
  type CompactionMessage,
} from "../src/domain/compaction.ts";
import { buildContextMessage, buildSystemPrompt } from "../src/domain/system-prompt.ts";

function message(
  ordinal: number,
  role: "user" | "assistant" | "tool",
  content: string,
): CompactionMessage {
  return { ordinal, role, content };
}

test("estimateTokens charges CJK text more than ASCII and counts tool calls", () => {
  const ascii = estimateTokens([{ ordinal: 0, role: "user", content: "a".repeat(400) }]);
  const cjk = estimateTokens([{ ordinal: 0, role: "user", content: "字".repeat(400) }]);
  assert.ok(cjk > ascii * 2, `expected CJK estimate ${cjk} to exceed ASCII ${ascii}`);
  assert.ok(estimateTokens([{ ordinal: 0, role: "user", content: "" }]) >= 4);
  const withTools = estimateTokens([
    {
      ordinal: 0,
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "run_shell", arguments: "{\"command\":\"ls\"}" }],
    },
  ]);
  assert.ok(withTools > 4);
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

test("planCompaction summarizes whole turns and keeps the recent tail", () => {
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

test("planCompaction keeps a tool_call and its tool results in the same span", () => {
  const messages: CompactionMessage[] = [
    message(1, "user", "u1"),
    {
      ordinal: 2,
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "read_file", arguments: "{\"path\":\"a.txt\"}" }],
    },
    {
      ordinal: 3,
      role: "tool",
      content: "file content",
      toolCallId: "c1",
      name: "read_file",
    },
    message(4, "user", "u2"),
    message(5, "assistant", "a2"),
    message(6, "user", "current"),
  ];
  const plan = planCompaction(messages, {
    thresholdTokens: 1,
    retainMessages: 2,
    compactedThroughOrdinal: 0,
  });
  assert.ok(plan);
  assert.deepEqual(plan.toCompact.map((m) => m.ordinal), [1, 2, 3]);
  assert.equal(plan.retained[0]!.role, "user");
  assert.equal(plan.throughOrdinal, 3);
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

test("buildCompactionMessages replays tool calls and results with their roles", () => {
  const messages = buildCompactionMessages({
    systemPrompt: "sys",
    previousSummary: "old summary",
    toCompact: [
      message(1, "user", "u1"),
      {
        ordinal: 2,
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }],
      },
      {
        ordinal: 3,
        role: "tool",
        content: "file content",
        toolCallId: "c1",
        name: "read_file",
      },
    ],
  });
  assert.equal(messages[0]!.role, "system");
  assert.equal(messages[1]!.role, "user");
  assert.equal(messages[2]!.role, "assistant");
  assert.equal(messages[2]!.toolCalls?.[0]!.id, "c1");
  assert.equal(messages[3]!.role, "tool");
  assert.equal(messages[3]!.toolCallId, "c1");
  assert.match(messages[4]!.content, /previous-summary/);
  assert.match(messages[4]!.content, /CONTEXT CHECKPOINT COMPACTION/);
});

test("buildSystemPrompt is stable and buildContextMessage carries summary/memories", () => {
  const prompt = buildSystemPrompt({ workspacePath: "D:/ws", platform: "win32" });
  assert.doesNotMatch(prompt, /<compacted-summary>/);
  assert.doesNotMatch(prompt, /长期记忆/);

  const context = buildContextMessage({
    conversationSummary: "we were building X",
    memories: ["用户喜欢乌龙茶"],
  });
  assert.ok(context);
  assert.equal(context.role, "system");
  assert.match(context.content, /<compacted-summary>/);
  assert.match(context.content, /we were building X/);
  assert.match(context.content, /长期记忆/);
  assert.match(context.content, /乌龙茶/);
  assert.equal(buildContextMessage({}), null);
});
