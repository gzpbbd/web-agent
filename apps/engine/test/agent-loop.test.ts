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
import { ToolRegistry, type ToolDefinition } from "../src/domain/tools.ts";

const usage: ModelUsage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };

const echoTool: ToolDefinition = {
  name: "echo",
  description: "echo back text",
  parameters: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  async execute(args) {
    return { ok: true, content: `echo:${String(args.text ?? "")}` };
  },
};

function scriptedProvider(
  steps: ModelStreamPart[][],
): { provider: ModelProvider; requests: ModelStreamRequest[] } {
  const requests: ModelStreamRequest[] = [];
  const provider: ModelProvider = {
    model: "fake-1",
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
    tools: new ToolRegistry([echoTool]),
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
    workspaceId: "ws_test",
    workspacePath: process.cwd(),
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
        name: "echo",
        arguments: JSON.stringify({ text: "hello" }),
      },
      { type: "usage", usage },
      { type: "done" },
    ],
    [
      { type: "text_delta", delta: "工具已经返回 hello。" },
      { type: "usage", usage },
      { type: "done" },
    ],
  ]);
  const { events, result } = await run(makeLoop(provider));
  assert.equal(result.steps, 2);
  assert.equal(result.content, "工具已经返回 hello。");
  assert.equal(result.tools.length, 1);
  assert.equal(result.tools[0]?.name, "echo");
  assert.equal(result.tools[0]?.ok, true);
  assert.equal(result.tools[0]?.resultPreview, "echo:hello");
  assert.equal(result.usage.totalTokens, 30);

  const eventTypes = events.map((e) => e.type);
  assert.deepEqual(eventTypes, ["tool.started", "tool.finished", "message.delta"]);

  // The second model request must contain the assistant tool call + the tool result.
  const secondRequest = requests[1]!;
  assert.equal(secondRequest.messages.at(-2)?.role, "assistant");
  assert.equal(secondRequest.messages.at(-2)?.toolCalls?.[0]?.id, "call_1");
  assert.equal(secondRequest.messages.at(-1)?.role, "tool");
  assert.equal(secondRequest.messages.at(-1)?.toolCallId, "call_1");
  assert.equal(secondRequest.messages.at(-1)?.name, "echo");
  assert.equal(secondRequest.messages.at(-1)?.content, "echo:hello");
});

test("invalid tool arguments fail the tool but keep the loop alive", async () => {
  const { provider, requests } = scriptedProvider([
    [
      { type: "tool_call", id: "call_bad", name: "echo", arguments: "{broken" },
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

test("stops gracefully when the model keeps calling tools beyond maxSteps", async () => {
  const call: ModelStreamPart[] = [
    { type: "tool_call", id: "call_loop", name: "echo", arguments: "{}" },
    { type: "done" },
  ];
  const { provider, requests } = scriptedProvider([call, call, call]);
  const { result } = await run(makeLoop(provider, 3));
  assert.equal(result.stopReason, "max_steps");
  assert.equal(result.steps, 3);
  assert.equal(result.tools.length, 3);
  assert.equal(requests.length, 3);
});

test("maxSteps = 0 means no step cap: the loop ends when the model stops calling tools", async () => {
  const call: ModelStreamPart[] = [
    { type: "tool_call", id: "call_more", name: "echo", arguments: "{\"text\":\"a\"}" },
    { type: "done" },
  ];
  const calls: ModelStreamPart[][] = Array.from({ length: 8 }, () => call);
  calls.push([{ type: "text_delta", delta: "终于答完了" }, { type: "done" }]);
  const { provider, requests } = scriptedProvider(calls);
  const { result } = await run(makeLoop(provider, 0));
  assert.equal(result.stopReason, undefined);
  assert.equal(result.steps, 9);
  assert.equal(result.tools.length, 8);
  assert.equal(requests.length, 9);
  assert.match(result.content, /终于答完了/);
});

test("keeps each step's narration with its step and returns only the final answer text", async () => {
  const { provider, requests } = scriptedProvider([
    [
      { type: "text_delta", delta: "我先看一下文件。" },
      { type: "tool_call", id: "call_1", name: "echo", arguments: JSON.stringify({ text: "hi" }) },
      { type: "done" },
    ],
    [
      { type: "text_delta", delta: "答案：hi。" },
      { type: "done" },
    ],
  ]);
  const savedSteps: Array<{ text: string; toolCalls: Array<{ id: string }> }> = [];
  const savedTraces: Array<{ stepId: string; tools: Array<{ callId: string }> }> = [];
  const events: AgentLoopEvent[] = [];
  const loop = new AgentLoop({ provider, tools: new ToolRegistry([echoTool]), maxSteps: 5 });
  const result = await loop.run({
    runId: "run_test",
    threadId: "thread_test",
    workspaceId: "ws_test",
    workspacePath: process.cwd(),
    messages: [
      { role: "system", content: "test" },
      { role: "user", content: "hi" },
    ],
    signal: new AbortController().signal,
    emit: async (event) => {
      events.push(event);
    },
    persistence: {
      saveAssistantStep: async (input) => {
        savedSteps.push(input);
        return "step-1";
      },
      saveStepTraces: async (input) => {
        savedTraces.push(input);
      },
      saveToolResult: async () => undefined,
      spillToolOutput: async () => null,
    },
  });

  // The final message no longer repeats the narration of earlier steps.
  assert.equal(result.content, "答案：hi。");
  assert.equal(savedSteps.length, 1);
  assert.equal(savedSteps[0]?.text, "我先看一下文件。");
  assert.equal(savedSteps[0]?.toolCalls.length, 1);
  // Traces are attached to the same step message (ordered with the step).
  assert.equal(savedTraces.length, 1);
  assert.equal(savedTraces[0]?.stepId, "step-1");
  assert.equal(savedTraces[0]?.tools[0]?.callId, "call_1");
  // The next request's history carries the step text together with its tool calls.
  const assistant = requests[1]?.messages.find((message) => message.role === "assistant");
  assert.equal(assistant?.content, "我先看一下文件。");
  assert.equal(assistant?.toolCalls?.length, 1);
  // Events keep their order: text deltas → tool.started → tool.finished → next step's deltas.
  assert.deepEqual(
    events.map((event) => event.type),
    ["message.delta", "tool.started", "tool.finished", "message.delta"],
  );
});

test("an aborted signal stops the loop with RunCancelledError", async () => {
  const controller = new AbortController();
  const provider: ModelProvider = {
    model: "slow-1",
    async *stream(request) {
      yield { type: "text_delta", delta: "第一段" };
      controller.abort();
      if (request.signal.aborted) throw new DOMException("Aborted", "AbortError");
      yield { type: "text_delta", delta: "不应出现" };
    },
  };
  await assert.rejects(run(makeLoop(provider), controller.signal), RunCancelledError);
});
