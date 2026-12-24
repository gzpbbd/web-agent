import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AgentLoop,
  type AgentLoopEvent,
  type AgentLoopRetryOptions,
} from "../src/domain/agent-loop.ts";
import {
  ModelRequestError,
  type ModelProvider,
  type ModelStreamPart,
} from "../src/domain/model.ts";
import { ToolRegistry } from "../src/domain/tools.ts";

class FlakyProvider implements ModelProvider {
  readonly model = "flaky";
  calls = 0;

  constructor(
    private readonly failures: number,
    private readonly error: ModelRequestError,
  ) {}

  async *stream(): AsyncIterable<ModelStreamPart> {
    this.calls += 1;
    if (this.calls <= this.failures) throw this.error;
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done" };
  }
}

const fastRetry: AgentLoopRetryOptions = {
  maxAttempts: 3,
  baseDelayMs: 1,
  maxDelayMs: 2,
  jitterRatio: 0,
};

async function run(provider: ModelProvider, maxSteps = 5) {
  const events: AgentLoopEvent[] = [];
  const loop = new AgentLoop({
    provider,
    tools: new ToolRegistry([]),
    maxSteps,
    retry: fastRetry,
  });
  const result = await loop.run({
    runId: "r",
    threadId: "t",
    workspaceId: "ws",
    workspacePath: process.cwd(),
    messages: [{ role: "user", content: "hi" }],
    signal: new AbortController().signal,
    emit: async (event) => {
      events.push(event);
    },
  });
  return { events, result };
}

test("retries a retryable error at the step boundary and records model.retry", async () => {
  const provider = new FlakyProvider(
    2,
    new ModelRequestError("rate limited", "RATE_LIMIT", 429, 1),
  );
  const { events, result } = await run(provider);
  assert.equal(provider.calls, 3);
  assert.equal(result.content, "ok");
  const retries = events.filter((event) => event.type === "model.retry");
  assert.equal(retries.length, 2);
  assert.ok(retries.every((event) => event.type === "model.retry" && event.code === "RATE_LIMIT"));
});

test("does not retry terminal errors", async () => {
  const provider = new FlakyProvider(
    1,
    new ModelRequestError("unauthorized", "HTTP", 401),
  );
  await assert.rejects(run(provider), /unauthorized/);
  assert.equal(provider.calls, 1);
});

test("does not retry after partial output", async () => {
  const provider: ModelProvider = {
    model: "partial",
    async *stream() {
      yield { type: "text_delta", delta: "half" };
      throw new ModelRequestError("boom", "SERVER", 500);
    },
  };
  await assert.rejects(run(provider), /boom/);
});

test("retries an empty response", async () => {
  let calls = 0;
  const provider: ModelProvider = {
    model: "empty",
    async *stream() {
      calls += 1;
      if (calls === 1) {
        yield { type: "done" };
        return;
      }
      yield { type: "text_delta", delta: "ok" };
      yield { type: "done" };
    },
  };
  const { result } = await run(provider);
  assert.equal(calls, 2);
  assert.equal(result.content, "ok");
});

test("gives up after maxAttempts", async () => {
  const provider = new FlakyProvider(
    5,
    new ModelRequestError("rate limited", "RATE_LIMIT", 429, 1),
  );
  await assert.rejects(run(provider), /rate limited/);
  assert.equal(provider.calls, 3);
});
