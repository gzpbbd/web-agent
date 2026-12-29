import type { ToolTrace } from "@web-agent/contracts";
import { ModelRequestError } from "./model.ts";
import type {
  ModelMessage,
  ModelProvider,
  ModelToolCall,
  ModelUsage,
} from "./model.ts";
import type { AgentDeviceTarget } from "./system-prompt.ts";
import type { ToolExecutionResult, ToolExecutor } from "./tools.ts";
import { classifyToolRisk, type ToolRisk } from "./permissions.ts";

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
    }
  | {
      type: "model.retry";
      attempt: number;
      delayMs: number;
      code: string;
      message: string;
    };

/**
 * Persistence port for step-level messages. The loop stays domain-pure; the
 * worker adapts this to `engine_messages` so a crash cannot lose completed
 * tool calls/results.
 */
export interface AgentLoopPersistence {
  /**
   * Persist an intermediate assistant step (its narration + tool calls) and
   * return the step's message id. Steps are written in run order so the
   * transcript can be replayed as text → tools → text → tools …, like Codex
   * stores ResponseItems in sequence.
   */
  saveAssistantStep(input: {
    text: string;
    toolCalls: ModelToolCall[];
    /** 该步的思考原文（thinking 模型才有），用于回传给模型与界面展示。 */
    reasoning?: string;
  }): Promise<string>;
  /** Attach the step's tool traces (ok / preview / duration) to the step row. */
  saveStepTraces(input: { stepId: string; tools: ToolTrace[] }): Promise<void>;
  /** Persist one tool result linked to its tool_call id. */
  saveToolResult(input: {
    toolCallId: string;
    name: string;
    content: string;
  }): Promise<void>;
  /** Store an oversized tool output and return the id the model can read back. */
  spillToolOutput(input: { toolName: string; content: string }): Promise<{ id: string } | null>;
}

/** Asks the host whether a non-read tool may run; blocks until decided. */
export interface AgentLoopPermissionPort {
  request(input: {
    toolName: string;
    args: Record<string, unknown>;
    risk: ToolRisk;
  }): Promise<{ approved: boolean; reason?: string }>;
}

export interface AgentLoopRetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
}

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
  persistence?: AgentLoopPersistence;
  permissions?: AgentLoopPermissionPort;
}

export interface AgentLoopResult {
  /**
   * Final answer text — the last step's text only. Narration from earlier
   * steps is kept on each step row (`saveAssistantStep`) so the transcript and
   * the next turn's model history keep the original step order.
   */
  content: string;
  usage: ModelUsage;
  tools: ToolTrace[];
  steps: number;
  /** 最后一步的思考原文（模型没有返回思考则为 undefined）。 */
  reasoning?: string;
  /** Set when the loop stopped because it reached the step budget. */
  stopReason?: "max_steps";
}

export interface AgentLoopDeps {
  provider: ModelProvider;
  tools: ToolExecutor;
  /**
   * Hard cap on assistant steps per run. 0 (or negative) = no cap — the loop
   * ends when the model stops calling tools, like Codex / dsh; bound runaway
   * runs with context compaction, repeat-call reminders, cancellation and
   * (optionally) this budget for cost-sensitive deployments.
   */
  maxSteps: number;
  retry?: Partial<AgentLoopRetryOptions>;
  /** Tool results longer than this are spilled and replaced by head + tail. */
  toolOutputSpillChars?: number;
}

const DEFAULT_RETRY: AgentLoopRetryOptions = {
  maxAttempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
};
const DEFAULT_SPILL_CHARS = 8192;
const SPILL_HEAD_CHARS = 4096;
const SPILL_TAIL_CHARS = 1024;
const REPEAT_REMINDERS = new Set([3, 5, 8]);

function addUsage(target: ModelUsage, addition: ModelUsage): void {
  target.promptTokens += addition.promptTokens;
  target.completionTokens += addition.completionTokens;
  target.totalTokens += addition.totalTokens;
}

function copyUsage(usage: ModelUsage): ModelUsage {
  return { ...usage };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new RunCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RunCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseToolArguments(raw: string): {
  args: Record<string, unknown>;
  error: string | null;
} {
  if (!raw.trim()) return { args: {}, error: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { args: {}, error: "工具参数必须是 JSON 对象" };
    }
    return { args: parsed as Record<string, unknown>, error: null };
  } catch {
    return { args: {}, error: "工具参数不是合法的 JSON" };
  }
}

function invalidToolArgumentsResult(message: string): ToolExecutionResult {
  return {
    ok: false,
    content: message,
    error: { code: "INVALID_ARGS", message },
  };
}

/**
 * The reasoning-acting loop.
 *
 * It owns no durable state: history is passed in, persistence and event
 * emission happen through injected ports, and the model is an injected port.
 * Retries happen at the step boundary: a failed attempt that produced no
 * output is re-requested from scratch, so partial text never enters history.
 */
export class AgentLoop {
  constructor(private readonly deps: AgentLoopDeps) {}

  async run(input: AgentLoopInput): Promise<AgentLoopResult> {
    const { provider, tools, maxSteps } = this.deps;
    const retry: AgentLoopRetryOptions = { ...DEFAULT_RETRY, ...this.deps.retry };
    const spillChars = this.deps.toolOutputSpillChars ?? DEFAULT_SPILL_CHARS;
    const conversation: ModelMessage[] = [...input.messages];
    // Text of the latest step. Earlier steps' narration is persisted with their
    // step rows (and sent back to the model as that step's assistant content).
    let finalText = "";
    let lastStepReasoning = "";
    const usage: ModelUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const traces: ToolTrace[] = [];
    const repeatCounts = new Map<string, number>();
    let steps = 0;
    const primaryDevice =
      input.devices?.find((device) => device.id === input.primaryDeviceId) ?? input.devices?.[0];

    while (maxSteps <= 0 || steps < maxSteps) {
      steps += 1;
      if (input.signal.aborted) throw new RunCancelledError();

      let stepText = "";
      let stepReasoning = "";
      let pendingCalls: ModelToolCall[] = [];
      let attempt = 0;

      // Retry loop: one attempt = one full model request + stream read.
      while (true) {
        attempt += 1;
        stepText = "";
        stepReasoning = "";
        pendingCalls = [];
        const usageBeforeAttempt = copyUsage(usage);
        try {
          const stream = provider.stream({
            messages: conversation,
            tools: tools.specs(),
            signal: input.signal,
          });

          for await (const part of stream) {
            if (input.signal.aborted) throw new RunCancelledError();
            switch (part.type) {
              case "text_delta":
                stepText += part.delta;
                await input.emit({ type: "message.delta", delta: part.delta });
                break;
              case "reasoning_delta":
                // 思考内容只留在内存里随步骤落库，不进事件流（避免事件膨胀）。
                stepReasoning += part.delta;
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

          if (stepText.length === 0 && pendingCalls.length === 0) {
            throw new ModelRequestError("模型返回空响应", "EMPTY_RESPONSE");
          }
          break;
        } catch (error) {
          if (input.signal.aborted) throw new RunCancelledError();
          if (!(error instanceof ModelRequestError)) throw error;
          if (error.code === "CONTEXT_WINDOW_EXCEEDED") throw error;
          if (!error.retryable || attempt >= retry.maxAttempts) throw error;
          // Never retry an attempt that already produced visible output: the
          // next attempt would duplicate text or tool calls.
          if (stepText.length > 0 || pendingCalls.length > 0) throw error;

          // Restore accumulators modified by the failed attempt.
          usage.promptTokens = usageBeforeAttempt.promptTokens;
          usage.completionTokens = usageBeforeAttempt.completionTokens;
          usage.totalTokens = usageBeforeAttempt.totalTokens;

          const base = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (attempt - 1));
          const jitter = base * retry.jitterRatio * (Math.random() * 2 - 1);
          let delayMs = Math.max(0, Math.round(base + jitter));
          if (error.retryAfterMs !== undefined) {
            delayMs = Math.max(delayMs, Math.min(60_000, error.retryAfterMs));
          }
          await input.emit({
            type: "model.retry",
            attempt,
            delayMs,
            code: error.code,
            message: error.message,
          });
          await sleepWithSignal(delayMs, input.signal);
        }
      }

      if (input.signal.aborted) throw new RunCancelledError();

      finalText = stepText;
      lastStepReasoning = stepReasoning;
      if (pendingCalls.length === 0) {
        return {
          content: finalText,
          usage,
          tools: traces,
          steps,
          reasoning: stepReasoning || undefined,
        };
      }

      // Persist the assistant step before executing tools so a crash leaves a
      // complete tool_call/tool_result pairing (or a visibly incomplete one).
      let stepId: string | null = null;
      if (input.persistence) {
        stepId = await input.persistence.saveAssistantStep({
          text: stepText,
          toolCalls: pendingCalls,
          reasoning: stepReasoning || undefined,
        });
      }
      conversation.push({
        role: "assistant",
        content: stepText,
        toolCalls: pendingCalls,
        reasoningContent: stepReasoning || undefined,
      });

      const parsedCalls = pendingCalls.map((call) => ({
        call,
        ...parseToolArguments(call.arguments),
      }));
      const allReadOnly = pendingCalls.every(
        (call) => tools.isReadOnly?.(call.name) === true,
      );
      const executions: Array<{
        call: ModelToolCall;
        result: ToolExecutionResult;
        durationMs: number;
      }> = [];

      if (allReadOnly) {
        const startedAt = new Map<string, number>();
        for (const entry of parsedCalls) {
          await input.emit({
            type: "tool.started",
            callId: entry.call.id,
            name: entry.call.name,
            arguments: entry.error ? entry.call.arguments : entry.args,
            deviceId: primaryDevice?.id,
          });
          startedAt.set(entry.call.id, performance.now());
        }
        const results = await Promise.all(
          parsedCalls.map((entry) =>
            entry.error
              ? Promise.resolve(invalidToolArgumentsResult(entry.error))
              : tools.execute(
              entry.call.name,
              entry.args,
              {
                runId: input.runId,
                threadId: input.threadId,
                workspaceId: input.workspaceId,
                workspacePath: input.workspacePath,
                deviceId: primaryDevice?.id,
                deviceName: primaryDevice?.name,
                signal: input.signal,
              },
            ),
          ),
        );
        for (const [index, entry] of parsedCalls.entries()) {
          executions.push({
            call: entry.call,
            result: results[index]!,
            durationMs: Math.round(performance.now() - (startedAt.get(entry.call.id) ?? performance.now())),
          });
        }
      } else {
        for (const entry of parsedCalls) {
          await input.emit({
            type: "tool.started",
            callId: entry.call.id,
            name: entry.call.name,
            arguments: entry.error ? entry.call.arguments : entry.args,
            deviceId: primaryDevice?.id,
          });
          const startedAt = performance.now();
          let result: ToolExecutionResult;
          if (entry.error) {
            result = invalidToolArgumentsResult(entry.error);
          } else {
            const risk = classifyToolRisk(entry.call.name, entry.args);
            let approved = true;
            let denyReason: string | undefined;
            if (input.permissions && risk !== "read" && risk !== "plan") {
              const permission = await input.permissions.request({
                toolName: entry.call.name,
                args: entry.args,
                risk,
              });
              approved = permission.approved;
              denyReason = permission.reason;
            }
            result = approved
              ? await tools.execute(entry.call.name, entry.args, {
                runId: input.runId,
                threadId: input.threadId,
                workspaceId: input.workspaceId,
                workspacePath: input.workspacePath,
                deviceId: primaryDevice?.id,
                deviceName: primaryDevice?.name,
                signal: input.signal,
              })
              : {
                  ok: false,
                  content: denyReason ?? "权限不足，工具调用被拒绝",
                  error: {
                    code: "PERMISSION_DENIED",
                    message: denyReason ?? "权限不足",
                  },
                };
          }
          executions.push({
            call: entry.call,
            result,
            durationMs: Math.round(performance.now() - startedAt),
          });
        }
      }

      const parsedById = new Map(parsedCalls.map((entry) => [entry.call.id, entry]));
      let repeatReminder: string | null = null;

      for (const { call, result, durationMs } of executions) {
        const entry = parsedById.get(call.id);
        let toolContent = result.content;

        const spillThreshold = Math.max(
          spillChars,
          SPILL_HEAD_CHARS + SPILL_TAIL_CHARS + 1,
        );
        if (input.persistence && toolContent.length > spillThreshold) {
          try {
            const spilled = await input.persistence.spillToolOutput({
              toolName: call.name,
              content: toolContent,
            });
            if (spilled) {
              toolContent =
                `${toolContent.slice(0, SPILL_HEAD_CHARS)}\n\n` +
                `[... 输出过长，完整内容已保存。调用 read_tool_output(id="${spilled.id}") 查看全文 ...]\n\n` +
                toolContent.slice(-SPILL_TAIL_CHARS);
            }
          } catch {
            // Spill is best-effort: never replace readable content with a path
            // that does not exist.
          }
        }

        if (input.persistence) {
          await input.persistence.saveToolResult({
            toolCallId: call.id,
            name: call.name,
            content: toolContent,
          });
        }

        const resultPreview = result.content.slice(0, 500);
        const args = entry?.error ? call.arguments : (entry?.args ?? {});
        traces.push({
          callId: call.id,
          name: call.name,
          arguments: args,
          ok: result.ok,
          resultPreview,
          durationMs,
          deviceId: result.deviceId ?? primaryDevice?.id,
          errorCode: result.error?.code,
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
          content: toolContent,
        });

        const signature = `${call.name}:${entry?.error ? call.arguments : stableStringify(entry?.args ?? {})}`;
        const count = (repeatCounts.get(signature) ?? 0) + 1;
        repeatCounts.set(signature, count);
        if (REPEAT_REMINDERS.has(count)) {
          repeatReminder =
            `[系统提示] 你已经连续 ${count} 次用相同参数调用工具 ${call.name}。` +
            "请检查上一次工具结果，换一种方法，或明确结束任务；不要继续重复相同调用。";
        }
      }

      if (input.signal.aborted) throw new RunCancelledError();

      if (input.persistence && stepId) {
        await input.persistence.saveStepTraces({
          stepId,
          tools: traces.slice(traces.length - executions.length),
        });
      }

      if (repeatReminder) {
        conversation.push({ role: "user", content: repeatReminder });
      }
    }

    return {
      content: finalText,
      usage,
      tools: traces,
      steps,
      reasoning: lastStepReasoning || undefined,
      stopReason: maxSteps > 0 ? "max_steps" : undefined,
    };
  }
}
