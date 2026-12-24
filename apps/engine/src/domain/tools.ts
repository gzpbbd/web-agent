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
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema describing the tool arguments. */
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecutionResult>;
}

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

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, content: `工具不存在: ${name}` };
    }
    try {
      return await tool.execute(args, ctx);
    } catch (error) {
      return {
        ok: false,
        content: `工具执行失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
