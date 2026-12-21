import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ModelProvider,
  ModelStreamPart,
  ModelStreamRequest,
  ModelUsage,
} from "../src/domain/model.ts";
import {
  AgentLoop,
  RunCancelledError,
  type AgentLoopEvent,
} from "../src/domain/agent-loop.ts";
import { ToolRegistry } from "../src/domain/tools.ts";
import { buildBuiltinTools } from "../src/infrastructure/tools/builtin.ts";

const usage: ModelUsage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };

function scriptedProvider(
  steps: ModelStreamPart[][],
): { provider: ModelProvider; requests: ModelStreamRequest[] } {
  const requests: ModelStreamRequest[] = [];
  const provider: ModelProvider = {
    key: "fake",
    label: "Fake",
    model: "fake-1",
    demoMode: true,
    async *stream(request) {
      requests.push(request);
      const parts = steps[requests.length - 1] ?? [
        { type: "text_delta", delta: "done" },
        { type: "done" },
      ];
      for (const part of parts) {
        if (request.signal.aborted) throw new DOMException("Aborted", "AbortError");
        yield part;
      }
    },
  };
  return { provider, requests };
}

function makeLoop(provider: ModelProvider, maxSteps = 5): AgentLoop {
  return new AgentLoop({
    provider,
    tools: new ToolRegistry(buildBuiltinTools()),
    maxSteps,
  });
}

async function run(
  loop: AgentLoop,
  signal = new AbortController().signal,
): Promise<{ events: AgentLoopEvent[]; result: Awaited<ReturnType<AgentLoop["run"]>> }> {
  const events: AgentLoopEvent[] = [];
  const result = await loop.run({
    runId: "run_test",
    threadId: "thread_test",
    messages: [
      { role: "system", content: "test" },
      { role: "user", content: "hi" },
    ],
    signal,
    emit: async (event) => {
      events.push(event);
    },
  });
  return { events, result };
}

test("streams a plain text answer and aggregates usage", async () => {
  const { provider } = scriptedProvider([
    [
      { type: "text_delta", delta: "你" },
      { type: "text_delta", delta: "好" },
      { type: "usage", usage },
      { type: "done" },
    ],
  ]);
  const { events, result } = await run(makeLoop(provider));
  assert.equal(result.content, "你好");
  assert.equal(result.steps, 1);
  assert.deepEqual(result.tools, []);
  assert.deepEqual(result.usage, usage);
  assert.deepEqual(
    events.filter((e) => e.type === "message.delta").map((e) => e.delta),
    ["你", "好"],
  );
});

test("runs a ReAct step: tool call -> tool result -> final answer", async () => {
  const { provider, requests } = scriptedProvider([
    [
      {
        type: "tool_call",
        id: "call_1",
        name: "get_current_time",
        arguments: JSON.stringify({ timezone: "Asia/Shanghai" }),
      },
      { type: "usage", usage },
      { type: "done" },
    ],
    [
      { type: "text_delta", delta: "现在是测试时间。" },
      { type: "usage", usage },
      { type: "done" },
    ],
  ]);
  const { events, result } = await run(makeLoop(provider));
  assert.equal(result.steps, 2);
  assert.equal(result.content, "现在是测试时间。");
  assert.equal(result.tools.length, 1);
  assert.equal(result.tools[0]?.name, "get_current_time");
  assert.equal(result.tools[0]?.ok, true);
  assert.equal(result.usage.totalTokens, 30);

  const eventTypes = events.map((e) => e.type);
  assert.deepEqual(eventTypes, [
    "tool.started",
    "tool.finished",
    "message.delta",
  ]);

  // The second model request must contain the assistant tool call + the tool result.
  const secondRequest = requests[1]!;
  assert.equal(secondRequest.messages.at(-2)?.role, "assistant");
  assert.equal(secondRequest.messages.at(-2)?.toolCalls?.[0]?.id, "call_1");
  assert.equal(secondRequest.messages.at(-1)?.role, "tool");
  assert.equal(secondRequest.messages.at(-1)?.toolCallId, "call_1");
  assert.match(secondRequest.messages.at(-1)?.content ?? "", /Asia\/Shanghai/);
});

test("invalid tool arguments fail the tool but keep the loop alive", async () => {
  const { provider, requests } = scriptedProvider([
    [
      { type: "tool_call", id: "call_bad", name: "get_current_time", arguments: "{broken" },
      { type: "done" },
    ],
    [{ type: "text_delta", delta: "参数不对，我换个方式回答。" }, { type: "done" }],
  ]);
  const { events, result } = await run(makeLoop(provider));
  const finished = events.find((e) => e.type === "tool.finished");
  assert.equal(finished?.type, "tool.finished");
  assert.equal(finished?.ok, false);
  assert.match(result.content, /参数不对/);
  assert.match(requests[1]?.messages.at(-1)?.content ?? "", /JSON/);
});

test("throws when the model keeps calling tools beyond maxSteps", async () => {
  const call: ModelStreamPart[] = [
    { type: "tool_call", id: "call_loop", name: "get_current_time", arguments: "{}" },
    { type: "done" },
  ];
  const { provider, requests } = scriptedProvider([call, call, call]);
  await assert.rejects(run(makeLoop(provider, 3)), /最大推理步数/);
  assert.equal(requests.length, 3);
});

test("an aborted signal stops the loop with RunCancelledError", async () => {
  const controller = new AbortController();
  const provider: ModelProvider = {
    key: "slow",
    label: "Slow",
    model: "slow-1",
    demoMode: true,
    async *stream(request) {
      yield { type: "text_delta", delta: "第一段" };
      controller.abort();
      if (request.signal.aborted) throw new DOMException("Aborted", "AbortError");
      yield { type: "text_delta", delta: "不应出现" };
    },
  };
  await assert.rejects(
    run(makeLoop(provider), controller.signal),
    RunCancelledError,
  );
});
