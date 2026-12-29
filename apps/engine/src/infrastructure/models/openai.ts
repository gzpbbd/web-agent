import { randomUUID } from "node:crypto";
import { ModelRequestError } from "../../domain/model.ts";
import type {
  ModelMessage,
  ModelErrorCode,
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
import { redactHeaders, truncateBody, type HttpLogRecorder } from "../logging/http-log.ts";

const CONTEXT_LENGTH_PATTERN =
  /context[_ ]length|context window|maximum context|too many tokens|token limit|exceeds? (the )?context|input is too long/i;

function retryAfterMs(headers: Headers): number | undefined {
  const value = headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function isContextLengthError(status: number, body: string): boolean {
  if (status !== 400 && status !== 413 && status !== 422) return false;
  return CONTEXT_LENGTH_PATTERN.test(body) || /context_length_exceeded/i.test(body);
}

function classifyHttpError(status: number, body: string): ModelErrorCode {
  if (status === 429) return "RATE_LIMIT";
  if (status >= 500) return "SERVER";
  if (isContextLengthError(status, body)) return "CONTEXT_WINDOW_EXCEEDED";
  return "HTTP";
}

export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** When set, captures one request/response pair into infra_http_logs. */
  httpLog?: {
    recorder: HttpLogRecorder;
    runId: string;
    threadId: string;
  };
}

interface OpenAIDeltaToolCall {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIChatChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      /** DeepSeek / Zhipu thinking 模型的思考增量（部分网关叫 reasoning）。 */
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: OpenAIDeltaToolCall[];
    };
    finish_reason?: string | null;
  }>;
  usage?: RawUsage | null;
  error?: { message?: string };
}

function toOpenAIMessage(message: ModelMessage): Record<string, unknown> {
  if (message.role === "assistant") {
    const out: Record<string, unknown> = {
      role: "assistant",
      content: message.toolCalls?.length ? message.content || null : message.content,
    };
    if (message.toolCalls?.length) {
      out.tool_calls = message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      }));
    }
    // DeepSeek / GLM 的 thinking 模式要求把 assistant 的 reasoning_content 原样
    // 回传，否则带 tool_calls 的请求会被拒绝为 400。只有模型真的返回过思考
    // 内容时才带上，普通 OpenAI 兼容模型不会看到这个字段。
    if (message.reasoningContent) out.reasoning_content = message.reasoningContent;
    return out;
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
  onText?: (text: string) => void,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      buffer += text;
      if (text) onText?.(text);
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        yield line;
      }
    }
    const tail = decoder.decode();
    buffer += tail;
    if (tail) onText?.(tail);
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
  readonly model: string;

  constructor(private readonly options: OpenAICompatibleOptions) {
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

    const url = `${this.options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const requestHeaders: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
      ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
    };
    const requestBody = JSON.stringify(payload);
    const httpLog = this.options.httpLog;
    const startedAt = Date.now();
    let responseStatus: number | null = null;
    let responseHeaders: Record<string, string> | null = null;
    let responseText = "";
    let responseTruncated = false;
    let logError: string | null = null;

    const appendResponseText = (chunk: string): void => {
      if (!httpLog) return;
      const room = httpLog.recorder.bodyLimit - responseText.length;
      if (room > 0) responseText += chunk.slice(0, room);
      if (chunk.length > room) responseTruncated = true;
    };
    const recordHttpLog = (): void => {
      if (!httpLog) return;
      const body = truncateBody(requestBody, httpLog.recorder.bodyLimit);
      httpLog.recorder.record({
        kind: "llm",
        runId: httpLog.runId,
        threadId: httpLog.threadId,
        method: "POST",
        url,
        requestHeaders: redactHeaders(requestHeaders),
        requestBody: body.text,
        responseStatus,
        responseHeaders,
        responseBody: responseText.length > 0 ? responseText : null,
        durationMs: Date.now() - startedAt,
        truncated: body.truncated || responseTruncated,
        error: logError,
      });
    };

    // 空闲超时（而不是整个请求的总时长）：thinking 模型常常先思考很久才吐
    // 第一个字，长回答也可能stream 很久；只要还在持续收到数据，就不该被
    // 掐断。只要连续 timeoutMs 没有任何数据才判定超时。
    const timeoutController = new AbortController();
    let timedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const armIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
      }, this.options.timeoutMs);
    };
    const stopIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    armIdleTimer();
    const signal = AbortSignal.any([request.signal, timeoutController.signal]);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: requestHeaders,
        body: requestBody,
        signal,
      });
    } catch (error) {
      logError = error instanceof Error ? error.message : String(error);
      stopIdleTimer();
      recordHttpLog();
      if (request.signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (timedOut) {
        throw new ModelRequestError(
          `模型请求超时（${this.options.timeoutMs}ms 无响应）`,
          "TIMEOUT",
        );
      }
      throw new ModelRequestError(`模型请求失败: ${logError}`, "TRANSPORT");
    }
    armIdleTimer();

    responseStatus = response.status;
    if (httpLog) {
      responseHeaders = redactHeaders(Object.fromEntries(response.headers.entries()));
    }

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      appendResponseText(body);
      logError = `模型服务返回 ${response.status}`;
      stopIdleTimer();
      recordHttpLog();
      throw new ModelRequestError(
        `模型服务返回 ${response.status}: ${body.replace(/\s+/g, " ").slice(0, 300)}`,
        classifyHttpError(response.status, body),
        response.status,
        retryAfterMs(response.headers),
      );
    }
    if (!response.body) {
      logError = "模型服务没有返回流式响应体";
      stopIdleTimer();
      recordHttpLog();
      throw new ModelRequestError("模型服务没有返回流式响应体", "TRANSPORT");
    }

    const accumulated = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();
    let streamedText = "";
    let rawUsage: RawUsage | null = null;
    let finishReason: string | undefined;

    try {
      for await (const line of readLines(response.body, httpLog ? appendResponseText : undefined)) {
        // 收到数据就重新计时：流一直有进展就不会触发超时。
        armIdleTimer();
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
        if (chunk.error?.message) {
          throw new ModelRequestError(
            `模型服务错误: ${chunk.error.message}`,
            "PROVIDER_ERROR",
          );
        }
        if (chunk.usage) rawUsage = chunk.usage;

        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;

        const delta = choice.delta;
        if (typeof delta?.content === "string" && delta.content.length > 0) {
          streamedText += delta.content;
          yield { type: "text_delta", delta: delta.content };
        }
        const reasoning = delta?.reasoning_content ?? delta?.reasoning;
        if (typeof reasoning === "string" && reasoning.length > 0) {
          yield { type: "reasoning_delta", delta: reasoning };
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
      logError = error instanceof Error ? error.message : String(error);
      if (request.signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (timedOut) {
        throw new ModelRequestError(
          `模型请求超时（${this.options.timeoutMs}ms 无响应）`,
          "TIMEOUT",
        );
      }
      if (error instanceof ModelRequestError) throw error;
      throw new ModelRequestError(`模型流读取失败: ${logError}`, "TRANSPORT");
    } finally {
      stopIdleTimer();
      recordHttpLog();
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
