import type { ToolDefinition } from "../../domain/tools.ts";
import type { EngineStore } from "../persistence/store.ts";

const MAX_MEMORY_CHARS = 500;

/**
 * Long-term memory tools. Memories are scoped to the conversation's workspace
 * snapshot, so every conversation in the same workspace (including brand-new
 * ones) can recall them. The same rows are injected into the system prompt
 * before each run; these tools let the model read and write them explicitly.
 */
export function buildMemoryTools(store: EngineStore): ToolDefinition[] {
  return [
    {
      name: "save_memory",
      timeoutMs: 10_000,
      description:
        "保存一条需要长期记住的用户事实或偏好（跨会话生效）。只在用户明确说“记住…”或给出以后可复用的稳定信息时调用；不要保存一次性任务细节、密码、令牌等敏感凭据。",
      parameters: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "一条简洁、独立、可复用的事实，最多 500 字",
          },
        },
        required: ["content"],
      },
      async execute(args, ctx) {
        const content = typeof args.content === "string" ? args.content.trim() : "";
        if (!content) return { ok: false, content: "content 不能为空" };
        if (content.length > MAX_MEMORY_CHARS) {
          return { ok: false, content: `content 最多 ${MAX_MEMORY_CHARS} 字` };
        }
        const saved = await store.saveMemory(ctx.workspaceId, content, ctx.runId);
        return {
          ok: true,
          content: saved.created ? `已记住：${content}` : `这条记忆已存在：${content}`,
        };
      },
    },
    {
      name: "search_memories",
      readOnly: true,
      timeoutMs: 10_000,
      description:
        "检索这个工作区的长期记忆。需要回忆用户偏好、约定或历史决定时调用；query 为空则返回最近使用的记忆。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "关键词，可为空" },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description: "返回条数，默认 5",
          },
        },
      },
      async execute(args, ctx) {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const rawLimit = Number(args.limit ?? 5);
        const limit = Number.isFinite(rawLimit)
          ? Math.min(20, Math.max(1, Math.trunc(rawLimit)))
          : 5;
        const rows = await store.searchMemories(ctx.workspaceId, query, limit);
        if (rows.length === 0) return { ok: true, content: "没有找到相关记忆。" };
        return {
          ok: true,
          content: rows.map((row, index) => `${index + 1}. ${row.content}`).join("\n"),
        };
      },
    },
  ];
}
