import type { ToolTrace } from "@web-agent/contracts";
import type {
  ModelMessage,
  ModelProvider,
  ModelUsage,
} from "./model.ts";
import type { AgentDeviceTarget } from "./system-prompt.ts";
import type { ToolExecutor } from "./tools.ts";

export class RunCancelledError extends Error {
  constructor() {
    super("run cancelled");
    this.name = "RunCancelledError";
  }
}

export type AgentLoopEvent =
  | { type: "message.delta"; delta: string }
  | {
      type: "tool.started";
      callId: string;
      name: string;
      arguments: unknown;
      deviceId?: string;
    }
  | {
      type: "tool.finished";
      callId: string;
      name: string;
      ok: boolean;
      resultPreview: string;
      durationMs: number;
      deviceId?: string;
    };

export interface AgentLoopInput {
  runId: string;
  threadId: string;
  /** Workspace snapshot id, forwarded to tools that need workspace-scoped state. */
  workspaceId: string;
  /** Directory that file / shell tools are allowed to work in. */
  workspacePath: string;
  /** Devices mounted in this thread; the tool executor decides where each call runs. */
  devices?: readonly AgentDeviceTarget[];
  /** Default target when a tool call omits `device`. */
  primaryDeviceId?: string;
  /** Full prompt: system message + persisted conversation history. */
  messages: ModelMessage[];
  signal: AbortSignal;
  emit: (event: AgentLoopEvent) => Promise<void>;
}

export interface AgentLoopResult {
  /** Everything the assistant said across all steps of this run. */
  content: string;
  usage: ModelUsage;
  tools: ToolTrace[];
  steps: number;
}

export interface AgentLoopDeps {
  provider: ModelProvider;
  tools: ToolExecutor;
  maxSteps: number;
}

function addUsage(target: ModelUsage, addition: ModelUsage): void {
  target.promptTokens += addition.promptTokens;
  target.completionTokens += addition.completionTokens;
  target.totalTokens += addition.totalTokens;
}

/**
 * The reasoning-acting loop.
 *
 * It owns no state at all: history is passed in, persistence and event
 * emission happen through the injected `emit` callback, and the model is an
 * injected port. That keeps the domain layer framework-free and lets the
 * worker host it in any process.
 */
export class AgentLoop {
  constructor(private readonly deps: AgentLoopDeps) {}

  async run(input: AgentLoopInput): Promise<AgentLoopResult> {
    const { provider, tools, maxSteps } = this.deps;
    const conversation: ModelMessage[] = [...input.messages];
    let content = "";
    const usage: ModelUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const traces: ToolTrace[] = [];
    let steps = 0;
    const primaryDevice =
      input.devices?.find((device) => device.id === input.primaryDeviceId) ?? input.devices?.[0];

    while (steps < maxSteps) {
      steps += 1;
      if (input.signal.aborted) throw new RunCancelledError();

      let stepText = "";
      const pendingCalls: { id: string; name: string; arguments: string }[] = [];
      const stream = provider.stream({
        messages: conversation,
        tools: tools.specs(),
        signal: input.signal,
      });

      try {
        for await (const part of stream) {
          if (input.signal.aborted) throw new RunCancelledError();
          switch (part.type) {
            case "text_delta":
              stepText += part.delta;
              content += part.delta;
              await input.emit({ type: "message.delta", delta: part.delta });
              break;
            case "tool_call":
              pendingCalls.push({
                id: part.id,
                name: part.name,
                arguments: part.arguments,
              });
              break;
            case "usage":
              addUsage(usage, part.usage);
              break;
            case "done":
              break;
          }
        }
      } catch (error) {
        // Providers surface aborts as AbortError / DOMException. Normalize
        // them to one domain error so callers only need one cancellation path.
        if (input.signal.aborted) throw new RunCancelledError();
        throw error;
      }

      if (input.signal.aborted) throw new RunCancelledError();

      if (pendingCalls.length === 0) {
        return { content, usage, tools: traces, steps };
      }

      conversation.push({
        role: "assistant",
        content: stepText,
        toolCalls: pendingCalls,
      });

      for (const call of pendingCalls) {
        if (input.signal.aborted) throw new RunCancelledError();

        let args: Record<string, unknown> = {};
        let argsError: string | null = null;
        try {
          const parsed: unknown = call.arguments.trim()
            ? JSON.parse(call.arguments)
            : {};
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            argsError = "工具参数必须是 JSON 对象";
          } else {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          argsError = "工具参数不是合法的 JSON";
        }

        await input.emit({
          type: "tool.started",
          callId: call.id,
          name: call.name,
          arguments: argsError ? call.arguments : args,
          deviceId: primaryDevice?.id,
        });

        const startedAt = performance.now();
        const result = argsError
          ? { ok: false, content: argsError }
          : await tools.execute(call.name, args, {
              runId: input.runId,
              threadId: input.threadId,
              workspaceId: input.workspaceId,
              workspacePath: input.workspacePath,
              deviceId: primaryDevice?.id,
              deviceName: primaryDevice?.name,
              signal: input.signal,
            });
        const durationMs = Math.round(performance.now() - startedAt);
        const resultPreview = result.content.slice(0, 500);
        traces.push({
          callId: call.id,
          name: call.name,
          arguments: argsError ? call.arguments : args,
          ok: result.ok,
          resultPreview,
          durationMs,
          deviceId: result.deviceId ?? primaryDevice?.id,
        });

        await input.emit({
          type: "tool.finished",
          callId: call.id,
          name: call.name,
          ok: result.ok,
          resultPreview,
          durationMs,
          deviceId: result.deviceId ?? primaryDevice?.id,
        });

        conversation.push({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: result.content,
        });
      }
    }

    throw new Error(`已达到最大推理步数（${maxSteps}），本次运行已停止`);
  }
}
