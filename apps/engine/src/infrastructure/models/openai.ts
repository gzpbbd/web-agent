import { randomUUID } from "node:crypto";
import type {
  ModelMessage,
  ModelProvider,
  ModelStreamPart,
  ModelStreamRequest,
} from "../../domain/model.ts";
import {
  estimatePromptTokens,
  estimateTokens,
  makeUsage,
  normalizeUsage,
  type RawUsage,
} from "./usage.ts";

export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  label?: string;
}

interface OpenAIDeltaToolCall {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIChatChunk {
  choices?: Array<{
    delta?: { content?: string | null; tool_calls?: OpenAIDeltaToolCall[] };
    finish_reason?: string | null;
  }>;
  usage?: RawUsage | null;
  error?: { message?: string };
}

function toOpenAIMessage(message: ModelMessage): Record<string, unknown> {
  if (message.role === "assistant" && message.toolCalls?.length) {
    return {
      role: "assistant",
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      })),
    };
  }
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolCallId,
      content: message.content,
    };
  }
  return { role: message.role, content: message.content };
}

async function* readLines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        yield line;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) yield buffer.replace(/\r$/, "");
  } finally {
    reader.releaseLock();
  }
}

/**
 * Small streaming adapter for any OpenAI-compatible /chat/completions endpoint
 * (OpenAI, DeepSeek, Qwen, vLLM, Ollama, ...). No vendor SDK is required.
 */
export class OpenAICompatibleProvider implements ModelProvider {
  readonly key = "openai";
  readonly label: string;
  readonly model: string;
  readonly demoMode = false;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.label = options.label ?? "OpenAI 兼容模型";
    this.model = options.model;
  }

  async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamPart> {
    const payload: Record<string, unknown> = {
      model: this.model,
      messages: request.messages.map(toOpenAIMessage),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.tools.length > 0) {
      payload.tools = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
      payload.tool_choice = "auto";
    }

    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const signal = AbortSignal.any([request.signal, timeout]);
    let response: Response;
    try {
      response = await fetch(
        `${this.options.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...(this.options.apiKey
              ? { authorization: `Bearer ${this.options.apiKey}` }
              : {}),
          },
          body: JSON.stringify(payload),
          signal,
        },
      );
    } catch (error) {
      if (request.signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (timeout.aborted) {
        throw new Error(`模型请求超时（${this.options.timeoutMs}ms）`);
      }
      throw error;
    }

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `模型服务返回 ${response.status}: ${body.replace(/\s+/g, " ").slice(0, 300)}`,
      );
    }
    if (!response.body) {
      throw new Error("模型服务没有返回流式响应体");
    }

    const accumulated = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();
    let streamedText = "";
    let rawUsage: RawUsage | null = null;
    let finishReason: string | undefined;

    try {
      for await (const line of readLines(response.body)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (!data) continue;
        if (data === "[DONE]") break;

        let chunk: OpenAIChatChunk;
        try {
          chunk = JSON.parse(data) as OpenAIChatChunk;
        } catch {
          continue;
        }
        if (chunk.error?.message) throw new Error(`模型服务错误: ${chunk.error.message}`);
        if (chunk.usage) rawUsage = chunk.usage;

        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;

        const delta = choice.delta;
        if (typeof delta?.content === "string" && delta.content.length > 0) {
          streamedText += delta.content;
          yield { type: "text_delta", delta: delta.content };
        }
        for (const piece of delta?.tool_calls ?? []) {
          const index = piece.index ?? 0;
          const acc = accumulated.get(index) ?? {
            id: "",
            name: "",
            arguments: "",
          };
          if (piece.id) acc.id = piece.id;
          if (piece.function?.name) acc.name += piece.function.name;
          if (piece.function?.arguments) acc.arguments += piece.function.arguments;
          accumulated.set(index, acc);
        }
      }
    } catch (error) {
      if (request.signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (timeout.aborted) {
        throw new Error(`模型请求超时（${this.options.timeoutMs}ms）`);
      }
      throw error;
    }

    for (const call of [...accumulated.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value)) {
      if (!call.name) continue;
      yield {
        type: "tool_call",
        id: call.id || `call_${randomUUID().slice(0, 12)}`,
        name: call.name,
        arguments: call.arguments || "{}",
      };
    }

    if (rawUsage) {
      yield { type: "usage", usage: normalizeUsage(rawUsage) };
    } else {
      const completionText =
        streamedText +
        [...accumulated.values()]
          .map((call) => call.name + call.arguments)
          .join("");
      yield {
        type: "usage",
        usage: makeUsage(
          estimatePromptTokens(request.messages),
          estimateTokens(completionText || " "),
        ),
      };
    }
    yield { type: "done", finishReason };
  }
}
