import type { ModelToolSpec } from "./model.ts";

export interface ToolContext {
  runId: string;
  threadId: string;
  /** Workspace snapshot id; long-term memory is scoped to it. */
  workspaceId: string;
  /** The directory on the target device this call runs in. */
  workspacePath: string;
  /** Device the call was routed to (set by the device router). */
  deviceId?: string;
  deviceName?: string;
  signal: AbortSignal;
}

export interface ToolExecutionResult {
  ok: boolean;
  content: string;
  /** Where the call actually ran, when it left this process. */
  deviceId?: string;
  error?: { code: string; message: string };
}

/** Anything that can run a tool call: the local registry or the device router. */
export interface ToolExecutor {
  execute(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolExecutionResult>;
  /** Tool catalogue exposed to the model. */
  specs(): ModelToolSpec[];
  /** Whether a tool is read-only and may run in parallel with other read-only tools. */
  isReadOnly?(name: string): boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema describing the tool arguments. */
  parameters: Record<string, unknown>;
  /** Hard timeout for this tool; the registry aborts and returns TOOL_TIMEOUT. */
  timeoutMs?: number;
  /** Read-only tools may run in parallel with other read-only tools. */
  readOnly?: boolean;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecutionResult>;
}

/** Tool-thrown error with a stable code that the model and retry logic can read. */
export class ToolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

/**
 * Engine-side tool registry. Device tools, MCP tools and plugin tools will
 * register through this same port in later milestones.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(tools: ToolDefinition[] = []) {
    for (const tool of tools) {
      if (this.tools.has(tool.name)) {
        throw new Error(`重复的工具名: ${tool.name}`);
      }
      this.tools.set(tool.name, tool);
    }
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  specs(): ModelToolSpec[] {
    return this.list().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }

  isReadOnly(name: string): boolean {
    return this.tools.get(name)?.readOnly === true;
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        ok: false,
        content: `工具不存在: ${name}`,
        error: { code: "TOOL_NOT_FOUND", message: `工具不存在: ${name}` },
      };
    }
    const timeoutMs = tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const timeoutController = new AbortController();
    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;
    const timeoutResult: ToolExecutionResult = {
      ok: false,
      content: `工具执行超时（${timeoutMs}ms）`,
      error: { code: "TOOL_TIMEOUT", message: `工具执行超时（${timeoutMs}ms）` },
    };
    const timeoutPromise = new Promise<ToolExecutionResult>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
        resolve(timeoutResult);
      }, timeoutMs);
      timer.unref?.();
    });
    const signal = AbortSignal.any([ctx.signal, timeoutController.signal]);
    const execution = tool.execute(args, { ...ctx, signal });
    // If the tool ignores the abort signal and rejects after the timeout, do
    // not turn that into an unhandled rejection.
    execution.catch(() => undefined);
    try {
      return await Promise.race([execution, timeoutPromise]);
    } catch (error) {
      if (timedOut) {
        return timeoutResult;
      }
      if (ctx.signal.aborted) {
        return {
          ok: false,
          content: "运行已取消",
          error: { code: "CANCELLED", message: "运行已取消" },
        };
      }
      if (error instanceof ToolError) {
        return {
          ok: false,
          content: error.message,
          error: { code: error.code, message: error.message },
        };
      }
      return {
        ok: false,
        content: `工具执行失败: ${error instanceof Error ? error.message : String(error)}`,
        error: {
          code: "TOOL_EXECUTION_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
