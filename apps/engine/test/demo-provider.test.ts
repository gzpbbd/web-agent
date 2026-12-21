import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ModelMessage,
  ModelStreamPart,
  ModelToolSpec,
} from "../src/domain/model.ts";
import { DemoModelProvider } from "../src/infrastructure/models/demo.ts";

const tools: ModelToolSpec[] = [
  {
    name: "get_current_time",
    description: "time",
    parameters: { type: "object", properties: {} },
  },
];

const signal = new AbortController().signal;

async function collect(
  provider: DemoModelProvider,
  messages: ModelMessage[],
): Promise<ModelStreamPart[]> {
  const parts: ModelStreamPart[] = [];
  for await (const part of provider.stream({ messages, tools, signal })) {
    parts.push(part);
  }
  return parts;
}

function text(parts: ModelStreamPart[]): string {
  return parts
    .filter((part): part is Extract<ModelStreamPart, { type: "text_delta" }> => part.type === "text_delta")
    .map((part) => part.delta)
    .join("");
}

test("demo provider streams a greeting with usage", async () => {
  const provider = new DemoModelProvider(0);
  const parts = await collect(provider, [{ role: "user", content: "你好" }]);
  assert.match(text(parts), /本地演示模型/);
  assert.ok(parts.some((part) => part.type === "usage"));
  assert.equal(parts.at(-1)?.type, "done");
});

test("demo provider asks for get_current_time, then answers from the tool result", async () => {
  const provider = new DemoModelProvider(0);
  const first = await collect(provider, [{ role: "user", content: "现在几点了？" }]);
  const call = first.find((part) => part.type === "tool_call");
  assert.equal(call?.type, "tool_call");
  assert.equal(call?.name, "get_current_time");
  assert.deepEqual(JSON.parse(call?.arguments ?? "{}"), { timezone: "Asia/Shanghai" });

  const toolResult = JSON.stringify({
    timeZone: "Asia/Shanghai",
    iso: new Date().toISOString(),
    local: "2026年12月21日星期一 23:00:00",
  });
  const second = await collect(provider, [
    { role: "user", content: "现在几点了？" },
    { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "get_current_time", arguments: "{}" }] },
    { role: "tool", toolCallId: "call_1", name: "get_current_time", content: toolResult },
  ]);
  assert.equal(second.some((part) => part.type === "tool_call"), false);
  assert.match(text(second), /2026年12月21日星期一 23:00:00/);
  assert.match(text(second), /get_current_time/);
});

test("demo provider returns a markdown code block for a debounce request", async () => {
  const provider = new DemoModelProvider(0);
  const parts = await collect(provider, [
    { role: "user", content: "帮我写一个 TypeScript 防抖函数" },
  ]);
  const answer = text(parts);
  assert.match(answer, /```ts/);
  assert.match(answer, /export function debounce/);
});

test("demo provider falls back to a clear demo-mode explanation", async () => {
  const provider = new DemoModelProvider(0);
  const parts = await collect(provider, [{ role: "user", content: "聊聊宇宙的起源" }]);
  const answer = text(parts);
  assert.match(answer, /本地演示模式/);
  assert.match(answer, /MODEL_PROVIDER=openai/);
});
