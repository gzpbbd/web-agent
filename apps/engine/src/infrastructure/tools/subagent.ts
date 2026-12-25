import type { ToolDefinition } from "../../domain/tools.ts";
import type { SpawnAgentInput } from "../../application/subagent-service.ts";

/** Port used by the subagent tools; the service implements it. */
export interface SubagentPort {
  spawn(input: SpawnAgentInput): Promise<{ agentId: string; threadId: string }>;
  wait(
    agentId: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ status: string; content: string; error?: string }>;
  sendInput(agentId: string, message: string): Promise<void>;
  close(agentId: string): Promise<void>;
}

const MAX_TASK_CHARS = 20_000;
const MAX_WAIT_MS = 1_800_000;

function failed(code: string, message: string) {
  return { ok: false, content: message, error: { code, message } };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function agentIdOf(args: Record<string, unknown>): string {
  return typeof args.agentId === "string" ? args.agentId.trim() : "";
}

/**
 * Subagent tools. The service resolves the parent run's model / permission
 * mode itself, so the tool only forwards the parent thread id and the task.
 */
export function buildSubagentTools(port: SubagentPort): ToolDefinition[] {
  return [
    {
      name: "spawn_agent",
      timeoutMs: 30_000,
      description:
        "启动一个子智能体处理独立、可并行的子任务（调研、独立实现、验证等）。子智能体在同一个工作区运行，有自己的上下文；用 wait_agent 获取结果，用 send_input 继续对话，用 close_agent 终止。最多同时 3 个，深度限制 1 层。",
      parameters: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description:
              "交给子智能体的完整、独立任务描述：目标、涉及文件、验收标准、需要返回什么",
          },
          label: { type: "string", description: "可选标签，便于追踪" },
        },
        required: ["task"],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const task = typeof args.task === "string" ? args.task.trim() : "";
        if (!task) return failed("INVALID_ARGS", "task 不能为空");
        if (task.length > MAX_TASK_CHARS) {
          return failed("INVALID_ARGS", `task 最多 ${MAX_TASK_CHARS} 字`);
        }
        const label = typeof args.label === "string" ? args.label.trim() : undefined;
        try {
          const { agentId } = await port.spawn({
            parentThreadId: ctx.threadId,
            task,
            label: label || undefined,
          });
          return {
            ok: true,
            content: `子智能体已启动：agentId=${agentId}。用 wait_agent 等待结果；期间可以继续做其它事。`,
          };
        } catch (error) {
          return failed("SPAWN_FAILED", `启动子智能体失败：${errorMessage(error)}`);
        }
      },
    },
    {
      name: "wait_agent",
      timeoutMs: MAX_WAIT_MS,
      description: "等待子智能体完成并返回其最终回答；超时则返回当前状态，可再次等待。",
      parameters: {
        type: "object",
        properties: {
          agentId: { type: "string", description: "spawn_agent 返回的 agentId" },
          timeoutMs: {
            type: "integer",
            minimum: 1000,
            maximum: MAX_WAIT_MS,
            description: "最长等待毫秒数，默认 300000",
          },
        },
        required: ["agentId"],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const agentId = agentIdOf(args);
        if (!agentId) return failed("INVALID_ARGS", "agentId 不能为空");
        const timeoutMs = Math.min(
          MAX_WAIT_MS,
          Math.max(1000, Number(args.timeoutMs ?? 300_000) || 300_000),
        );
        try {
          const result = await port.wait(agentId, timeoutMs, ctx.signal);
          const body = result.error
            ? `状态：${result.status}\n错误：${result.error}`
            : `状态：${result.status}\n\n${result.content || "（子智能体没有返回文本）"}`;
          return { ok: result.status === "completed", content: body };
        } catch (error) {
          return failed("WAIT_FAILED", `等待失败：${errorMessage(error)}`);
        }
      },
    },
    {
      name: "send_input",
      timeoutMs: 30_000,
      description:
        "向已完成/空闲的子智能体发送下一条消息，继续其上下文（例如让它根据你的反馈修正）。",
      parameters: {
        type: "object",
        properties: {
          agentId: { type: "string", description: "spawn_agent 返回的 agentId" },
          message: { type: "string", description: "要发送的消息" },
        },
        required: ["agentId", "message"],
        additionalProperties: false,
      },
      async execute(args) {
        const agentId = agentIdOf(args);
        const message = typeof args.message === "string" ? args.message.trim() : "";
        if (!agentId || !message) return failed("INVALID_ARGS", "agentId 和 message 不能为空");
        try {
          await port.sendInput(agentId, message);
          return { ok: true, content: "消息已发送；用 wait_agent 等待新的回复。" };
        } catch (error) {
          return failed("SEND_FAILED", `发送失败：${errorMessage(error)}`);
        }
      },
    },
    {
      name: "close_agent",
      timeoutMs: 30_000,
      description: "关闭子智能体并取消其正在进行的运行（已完成则只清理）。",
      parameters: {
        type: "object",
        properties: { agentId: { type: "string", description: "spawn_agent 返回的 agentId" } },
        required: ["agentId"],
        additionalProperties: false,
      },
      async execute(args) {
        const agentId = agentIdOf(args);
        if (!agentId) return failed("INVALID_ARGS", "agentId 不能为空");
        await port.close(agentId);
        return { ok: true, content: `子智能体 ${agentId} 已关闭。` };
      },
    },
  ];
}
