export interface ModelToolCall {
  id: string;
  name: string;
  /** Raw JSON string, exactly as returned by the model. */
  arguments: string;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ModelToolCall[];
  toolCallId?: string;
  name?: string;
  /**
   * 模型的思考原文（DeepSeek / GLM 等 thinking 模型的 reasoning_content）。
   * 带 tool_calls 的 assistant 消息必须把它原样回传给 API，否则会 400。
   */
  reasoningContent?: string;
}

export interface ModelToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type ModelStreamPart =
  | { type: "text_delta"; delta: string }
  | { type: "reasoning_delta"; delta: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "usage"; usage: ModelUsage }
  | { type: "done"; finishReason?: string };

export interface ModelStreamRequest {
  messages: ModelMessage[];
  tools: ModelToolSpec[];
  signal: AbortSignal;
}

export type ModelErrorCode =
  | "RATE_LIMIT"
  | "SERVER"
  | "TIMEOUT"
  | "TRANSPORT"
  | "CONTEXT_WINDOW_EXCEEDED"
  | "HTTP"
  | "PROVIDER_ERROR"
  | "EMPTY_RESPONSE";

/**
 * Structured provider failure. `retryable` decides whether the agent loop may
 * retry the whole step; `CONTEXT_WINDOW_EXCEEDED` is handled by the worker's
 * compaction recovery instead of the generic retry path.
 */
export class ModelRequestError extends Error {
  constructor(
    message: string,
    public readonly code: ModelErrorCode,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ModelRequestError";
  }

  get retryable(): boolean {
    return (
      this.code === "RATE_LIMIT" ||
      this.code === "SERVER" ||
      this.code === "TIMEOUT" ||
      this.code === "TRANSPORT" ||
      this.code === "EMPTY_RESPONSE"
    );
  }
}

/** Port implemented by the model adapter. The first version has one: OpenAI-compatible. */
export interface ModelProvider {
  readonly model: string;
  stream(request: ModelStreamRequest): AsyncIterable<ModelStreamPart>;
}
