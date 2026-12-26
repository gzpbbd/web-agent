import type { TodoItem } from "@web-agent/contracts";
import type { ToolDefinition } from "../../domain/tools.ts";
import type { EngineStore } from "../persistence/store.ts";

const MAX_TODOS = 50;
const MAX_TODO_CHARS = 500;

/** The model's plan/task list; persisted on the thread and shown in the UI. */
export function buildTodoTools(store: EngineStore): ToolDefinition[] {
  return [
    {
      name: "todo_write",
      timeoutMs: 10_000,
      description:
        "维护当前任务的计划/待办清单。复杂任务开始前先写入步骤，完成一步后把状态改成 completed，开始下一步改成 in_progress。状态只能是 pending / in_progress / completed。",
      parameters: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            maxItems: MAX_TODOS,
            items: {
              type: "object",
              properties: {
                content: { type: "string", description: "待办内容，一句话" },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "completed"],
                  description: "pending / in_progress / completed",
                },
              },
              required: ["content", "status"],
              additionalProperties: false,
            },
            description: "完整的待办列表（整体替换，不是增量）",
          },
        },
        required: ["todos"],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const raw = Array.isArray(args.todos) ? args.todos : [];
        if (raw.length > MAX_TODOS) {
          return {
            ok: false,
            content: `待办最多 ${MAX_TODOS} 项`,
            error: { code: "INVALID_ARGS", message: `待办最多 ${MAX_TODOS} 项` },
          };
        }
        const todos: TodoItem[] = [];
        for (const item of raw) {
          if (!item || typeof item !== "object") {
            return { ok: false, content: "待办项必须是对象", error: { code: "INVALID_ARGS", message: "待办项必须是对象" } };
          }
          const record = item as Record<string, unknown>;
          const content = typeof record.content === "string" ? record.content.trim() : "";
          const status = record.status;
          if (!content || content.length > MAX_TODO_CHARS) {
            return {
              ok: false,
              content: `待办内容必须为 1-${MAX_TODO_CHARS} 个字符`,
              error: { code: "INVALID_ARGS", message: "待办内容长度不合法" },
            };
          }
          if (status !== "pending" && status !== "in_progress" && status !== "completed") {
            return {
              ok: false,
              content: "待办状态必须是 pending / in_progress / completed",
              error: { code: "INVALID_ARGS", message: "待办状态不合法" },
            };
          }
          todos.push({ content, status });
        }
        await store.updateThreadPlan(ctx.threadId, todos);
        // Live update for the UI: the plan panel follows the agent while it works.
        await store.appendEvent(ctx.runId, { type: "plan.updated", todos });
        const completed = todos.filter((item) => item.status === "completed").length;
        const inProgress = todos.filter((item) => item.status === "in_progress").length;
        return {
          ok: true,
          content:
            `计划已更新：${todos.length} 项（${completed} 完成 / ${inProgress} 进行中 / ` +
            `${todos.length - completed - inProgress} 待办）`,
        };
      },
    },
  ];
}
