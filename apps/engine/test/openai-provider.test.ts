import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ModelMessage, ModelStreamPart, ModelToolSpec } from "../src/domain/model.ts";
import { OpenAICompatibleProvider } from "../src/infrastructure/models/openai.ts";

interface CapturedRequest {
  url: string;
  authorization: string | undefined;
  body: {
    model: string;
    stream: boolean;
    messages: Array<Record<string, unknown>>;
    tools?: Array<Record<string, unknown>>;
    tool_choice?: string;
  };
}

function sse(data: unknown): string {
  return `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
}

async function startFakeOpenAI(
  chunks: string[],
  captured: CapturedRequest[],
  status = 200,
  errorBody = "",
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    let raw = "";
    request.on("data", (part: Buffer) => {
      raw += part.toString("utf8");
    });
    request.on("end", () => {
      captured.push({
        url: request.url ?? "",
        authorization: request.headers.authorization,
        body: JSON.parse(raw) as CapturedRequest["body"],
      });
      if (status !== 200) {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(errorBody);
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const chunk of chunks) response.write(chunk);
      response.end();
    });
  };
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/** 按延迟逐段吐 SSE 的假模型服务，用来验证「空闲超时」：只要流还有进展就不该超时。 */
async function startSlowOpenAI(
  chunks: Array<{ text: string; delayMs: number }>,
  captured: CapturedRequest[],
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    let raw = "";
    request.on("data", (part: Buffer) => {
      raw += part.toString("utf8");
    });
    request.on("end", () => {
      captured.push({
        url: request.url ?? "",
        authorization: request.headers.authorization,
        body: JSON.parse(raw) as CapturedRequest["body"],
      });
      response.writeHead(200, { "content-type": "text/event-stream" });
      (async () => {
        for (const chunk of chunks) {
          if (chunk.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, chunk.delayMs));
          if (response.writableEnded) return;
          response.write(chunk.text);
        }
        response.end();
      })();
    });
  };
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function makeProvider(baseUrl: string, timeoutMs = 5000): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider({
    baseUrl,
    apiKey: "test-key",
    model: "test-model",
    timeoutMs,
  });
}

async function collect(
  provider: OpenAICompatibleProvider,
  messages: ModelMessage[],
  tools: ModelToolSpec[] = [],
): Promise<ModelStreamPart[]> {
  const parts: ModelStreamPart[] = [];
  for await (const part of provider.stream({
    messages,
    tools,
    signal: new AbortController().signal,
  })) {
    parts.push(part);
  }
  return parts;
}

test("OpenAI-compatible adapter streams text and usage", async () => {
  const captured: CapturedRequest[] = [];
  const server = await startFakeOpenAI(
    [
      sse({ choices: [{ delta: { content: "你" } }] }),
      sse({ choices: [{ delta: { content: "好" } }] }),
      sse({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 } }),
      sse("[DONE]"),
    ],
    captured,
  );
  try {
    const provider = makeProvider(server.baseUrl);
    assert.equal(provider.model, "test-model");

    const parts = await collect(provider, [
      { role: "system", content: "be helpful" },
      { role: "user", content: "打个招呼" },
    ]);

    const text = parts
      .filter((part): part is Extract<ModelStreamPart, { type: "text_delta" }> => part.type === "text_delta")
      .map((part) => part.delta)
      .join("");
    assert.equal(text, "你好");
    assert.deepEqual(
      parts.find((part) => part.type === "usage")?.usage,
      { promptTokens: 11, completionTokens: 2, totalTokens: 13 },
    );

    const request = captured[0]!;
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.authorization, "Bearer test-key");
    assert.equal(request.body.model, "test-model");
    assert.equal(request.body.stream, true);
    assert.deepEqual(request.body.messages, [
      { role: "system", content: "be helpful" },
      { role: "user", content: "打个招呼" },
    ]);
    assert.equal(request.body.tools, undefined);
  } finally {
    await server.close();
  }
});

test("OpenAI-compatible adapter accumulates streamed tool_calls", async () => {
  const captured: CapturedRequest[] = [];
  const server = await startFakeOpenAI(
    [
      sse({
        choices: [
          {
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_abc",
                  type: "function",
                  function: { name: "get_current_time", arguments: '{"time' },
                },
              ],
            },
          },
        ],
      }),
      sse({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: 'zone":"Asia/Shanghai"}' } },
              ],
            },
          },
        ],
      }),
      sse({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 } }),
      sse("[DONE]"),
    ],
    captured,
  );
  try {
    const provider = makeProvider(server.baseUrl);
    const tools: ModelToolSpec[] = [
      {
        name: "get_current_time",
        description: "time",
        parameters: { type: "object", properties: { timezone: { type: "string" } } },
      },
    ];
    const parts = await collect(provider, [{ role: "user", content: "几点了？" }], tools);
    const call = parts.find((part) => part.type === "tool_call");
    assert.equal(call?.type, "tool_call");
    assert.equal(call?.id, "call_abc");
    assert.equal(call?.name, "get_current_time");
    assert.deepEqual(JSON.parse(call.arguments), { timezone: "Asia/Shanghai" });

    const request = captured[0]!;
    assert.equal(request.body.tool_choice, "auto");
    assert.equal(request.body.tools?.[0]?.type, "function");
    assert.equal(
      (request.body.tools?.[0]?.function as { name?: string } | undefined)?.name,
      "get_current_time",
    );
  } finally {
    await server.close();
  }
});

test("OpenAI-compatible adapter surfaces an HTTP error with the response body", async () => {
  const captured: CapturedRequest[] = [];
  const server = await startFakeOpenAI(
    [],
    captured,
    401,
    JSON.stringify({ error: { message: "bad key" } }),
  );
  try {
    const provider = makeProvider(server.baseUrl);
    await assert.rejects(
      collect(provider, [{ role: "user", content: "hi" }]),
      /模型服务返回 401:.*bad key/,
    );
  } finally {
    await server.close();
  }
});

test("OpenAI-compatible adapter streams reasoning_content and echoes it back on assistant messages", async () => {
  const captured: CapturedRequest[] = [];
  const server = await startFakeOpenAI(
    [
      sse({ choices: [{ delta: { reasoning_content: "先想" } }] }),
      sse({ choices: [{ delta: { reasoning_content: "一下" } }] }),
      sse({ choices: [{ delta: { content: "答案" } }] }),
      sse("[DONE]"),
    ],
    captured,
  );
  try {
    const provider = makeProvider(server.baseUrl);
    const parts = await collect(provider, [{ role: "user", content: "问题" }]);
    const reasoning = parts
      .filter(
        (part): part is Extract<ModelStreamPart, { type: "reasoning_delta" }> =>
          part.type === "reasoning_delta",
      )
      .map((part) => part.delta)
      .join("");
    assert.equal(reasoning, "先想一下");

    // 第二轮：带 tool_calls 的 assistant 消息必须把思考原文回传给 API。
    await collect(provider, [
      { role: "user", content: "问题" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_1", name: "read_file", arguments: "{}" }],
        reasoningContent: "先想一下",
      },
      { role: "tool", toolCallId: "call_1", name: "read_file", content: "ok" },
    ]);
    const echoed = captured[1]!.body.messages[1]!;
    assert.equal(echoed.reasoning_content, "先想一下");
    // 没有思考内容的普通消息不带这个字段。
    assert.equal("reasoning_content" in captured[1]!.body.messages[0]!, false);
  } finally {
    await server.close();
  }
});

test("OpenAI-compatible adapter 的空闲超时会随着流式数据重置（长思考/长回答不会被总时长掐断）", async () => {
  const captured: CapturedRequest[] = [];
  // 每一段间隔 150ms < timeoutMs 300ms，但总时长 450ms > 300ms：按空闲超时应当成功。
  const server = await startSlowOpenAI(
    [
      { text: sse({ choices: [{ delta: { reasoning_content: "想" } }] }), delayMs: 0 },
      { text: sse({ choices: [{ delta: { reasoning_content: "好了" } }] }), delayMs: 150 },
      { text: sse({ choices: [{ delta: { content: "答案" } }] }), delayMs: 150 },
      { text: sse({ choices: [{ delta: { content: "。" } }] }), delayMs: 150 },
      { text: sse("[DONE]"), delayMs: 0 },
    ],
    captured,
  );
  try {
    const provider = makeProvider(server.baseUrl, 300);
    const parts = await collect(provider, [{ role: "user", content: "慢慢说" }]);
    const text = parts
      .filter((part): part is Extract<ModelStreamPart, { type: "text_delta" }> => part.type === "text_delta")
      .map((part) => part.delta)
      .join("");
    assert.equal(text, "答案。");
  } finally {
    await server.close();
  }
});

test("OpenAI-compatible adapter 在长时间没有任何数据时按空闲超时报错", async () => {
  const captured: CapturedRequest[] = [];
  // 发一段后彻底停住：超过 timeoutMs 没有新数据 → TIMEOUT。
  const server = await startSlowOpenAI(
    [
      { text: sse({ choices: [{ delta: { content: "开" } }] }), delayMs: 0 },
      { text: sse("[DONE]"), delayMs: 5000 },
    ],
    captured,
  );
  try {
    const provider = makeProvider(server.baseUrl, 300);
    await assert.rejects(
      collect(provider, [{ role: "user", content: "卡住" }]),
      /模型请求超时（300ms 无响应）/,
    );
  } finally {
    await server.close();
  }
});
