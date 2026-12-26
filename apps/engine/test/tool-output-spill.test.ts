import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AgentLoop,
  type AgentLoopPersistence,
  type AgentLoopRetryOptions,
} from "../src/domain/agent-loop.ts";
import type { ModelProvider, ModelStreamPart, ModelStreamRequest } from "../src/domain/model.ts";
import { ToolRegistry, type ToolDefinition } from "../src/domain/tools.ts";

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

test("spills oversized output and persists a trimmed tool result", async () => {
  const bigContent = "x".repeat(10_000);
  const persisted = {
    steps: [] as unknown[],
    results: [] as Array<{ content: string }>,
    spills: [] as Array<{ toolName: string; content: string }>,
  };
  const persistence: AgentLoopPersistence = {
    saveAssistantStep: async ({ text, toolCalls }) => {
      persisted.steps.push({ text, toolCalls });
      return "step-1";
    },
    saveStepTraces: async () => undefined,
    saveToolResult: async (input) => {
      persisted.results.push(input);
    },
    spillToolOutput: async (input) => {
      persisted.spills.push(input);
      return { id: "out-1" };
    },
  };
  const big: ToolDefinition = {
    name: "big",
    description: "test tool returning a large payload",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { ok: true, content: bigContent };
    },
  };
  const provider = new ScriptedProvider([
    [{ type: "tool_call", id: "c_big", name: "big", arguments: "{}" }, { type: "done" }],
    [{ type: "text_delta", delta: "done" }, { type: "done" }],
  ]);
  const loop = new AgentLoop({
    provider,
    tools: new ToolRegistry([big]),
    maxSteps: 5,
    retry: fastRetry,
    toolOutputSpillChars: 1_000,
  });
  const result = await loop.run({
    runId: "r",
    threadId: "t",
    workspaceId: "ws",
    workspacePath: process.cwd(),
    messages: [{ role: "user", content: "go" }],
    signal: new AbortController().signal,
    persistence,
    emit: async () => undefined,
  });

  assert.equal(result.content, "done");
  assert.equal(persisted.steps.length, 1);
  assert.equal(persisted.spills[0]!.content.length, 10_000);
  assert.match(persisted.results[0]!.content, /read_tool_output\(id="out-1"\)/);
  assert.ok(persisted.results[0]!.content.length < 10_000);
  assert.match(provider.requests[1]!.messages.at(-1)!.content, /read_tool_output/);
});
