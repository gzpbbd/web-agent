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
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "usage"; usage: ModelUsage }
  | { type: "done"; finishReason?: string };

export interface ModelStreamRequest {
  messages: ModelMessage[];
  tools: ModelToolSpec[];
  signal: AbortSignal;
}

/** Port implemented by every model adapter (demo, OpenAI compatible, ...). */
export interface ModelProvider {
  readonly key: string;
  readonly label: string;
  readonly model: string;
  readonly demoMode: boolean;
  stream(request: ModelStreamRequest): AsyncIterable<ModelStreamPart>;
}
