import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentLoop, type AgentLoopRetryOptions } from "../src/domain/agent-loop.ts";
import type { ModelProvider, ModelStreamPart, ModelStreamRequest } from "../src/domain/model.ts";
import { ToolRegistry, type ToolDefinition } from "../src/domain/tools.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class ScriptedProvider implements ModelProvider {
  readonly model = "scripted";
  readonly requests: ModelStreamRequest[] = [];
  private index = 0;

  constructor(private readonly steps: ModelStreamPart[][]) {}

  async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamPart> {
    this.requests.push(request);
    const step = this.steps[Math.min(this.index, this.steps.length - 1)]!;
    this.index += 1;
    yield* step;
  }
}

const fastRetry: AgentLoopRetryOptions = {
  maxAttempts: 2,
  baseDelayMs: 1,
  maxDelayMs: 2,
  jitterRatio: 0,
};

function tool(
  name: string,
  readOnly: boolean,
  delayMs: number,
  order: string[],
): ToolDefinition {
  return {
    name,
    description: `test tool ${name}`,
    readOnly,
    timeoutMs: 2_000,
    parameters: { type: "object", properties: {} },
    async execute() {
      order.push(`${name}-start`);
      await sleep(delayMs);
      order.push(`${name}-end`);
      return { ok: true, content: name };
    },
  };
}

test("runs read-only tools in parallel and keeps result order", async () => {
  const order: string[] = [];
  const slow = tool("slow", true, 60, order);
  const fast = tool("fast", true, 5, order);
  const provider = new ScriptedProvider([
    [
      { type: "tool_call", id: "c_slow", name: "slow", arguments: "{}" },
      { type: "tool_call", id: "c_fast", name: "fast", arguments: "{}" },
      { type: "done" },
    ],
    [{ type: "text_delta", delta: "done" }, { type: "done" }],
  ]);
  const loop = new AgentLoop({
    provider,
    tools: new ToolRegistry([slow, fast]),
    maxSteps: 5,
    retry: fastRetry,
  });
  const result = await loop.run({
    runId: "r",
    threadId: "t",
    workspaceId: "ws",
    workspacePath: process.cwd(),
    messages: [{ role: "user", content: "go" }],
    signal: new AbortController().signal,
    emit: async () => undefined,
  });
  assert.deepEqual(order, ["slow-start", "fast-start", "fast-end", "slow-end"]);
  assert.equal(result.content, "done");
  const second = provider.requests[1]!;
  assert.equal(second.messages.at(-2)?.toolCallId, "c_slow");
  assert.equal(second.messages.at(-1)?.toolCallId, "c_fast");
});

test("keeps write tools sequential", async () => {
  const order: string[] = [];
  const writer = tool("writer", false, 40, order);
  const reader = tool("reader", true, 5, order);
  const provider = new ScriptedProvider([
    [
      { type: "tool_call", id: "c_writer", name: "writer", arguments: "{}" },
      { type: "tool_call", id: "c_reader", name: "reader", arguments: "{}" },
      { type: "done" },
    ],
    [{ type: "text_delta", delta: "done" }, { type: "done" }],
  ]);
  const loop = new AgentLoop({
    provider,
    tools: new ToolRegistry([writer, reader]),
    maxSteps: 5,
    retry: fastRetry,
  });
  await loop.run({
    runId: "r",
    threadId: "t",
    workspaceId: "ws",
    workspacePath: process.cwd(),
    messages: [{ role: "user", content: "go" }],
    signal: new AbortController().signal,
    emit: async () => undefined,
  });
  assert.deepEqual(order, ["writer-start", "writer-end", "reader-start", "reader-end"]);
});
