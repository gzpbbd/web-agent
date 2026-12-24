import type { ToolDefinition } from "../../domain/tools.ts";
import type { EngineStore } from "../persistence/store.ts";

const DEFAULT_READ_CHARS = 8_000;
const MAX_READ_CHARS = 50_000;

/**
 * Reads back oversized tool outputs persisted by the loop's spill path.
 * The id is unguessable and the lookup is scoped to the current thread, so a
 * model cannot read another conversation's output.
 */
export function buildToolOutputTools(store: EngineStore): ToolDefinition[] {
  return [
    {
      name: "read_tool_output",
      description:
        "读取之前因过长而被保存的完整工具输出。工具结果会给出 id；用 offset/limit 分页读取。",
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "工具结果中给出的输出 ID",
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "起始字符偏移，默认 0",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_READ_CHARS,
            description: `最多读取字符数，默认 ${DEFAULT_READ_CHARS}`,
          },
        },
        required: ["id"],
      },
      timeoutMs: 10_000,
      readOnly: true,
      async execute(args, ctx) {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) {
          return {
            ok: false,
            content: "id 不能为空",
            error: { code: "INVALID_ARGS", message: "id 不能为空" },
          };
        }
        const rawOffset = Number(args.offset ?? 0);
        const rawLimit = Number(args.limit ?? DEFAULT_READ_CHARS);
        const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;
        const limit = Number.isFinite(rawLimit)
          ? Math.min(MAX_READ_CHARS, Math.max(1, Math.trunc(rawLimit)))
          : DEFAULT_READ_CHARS;
        const output = await store.readToolOutput(id, ctx.threadId);
        if (!output) {
          return {
            ok: false,
            content: `没有找到工具输出 ${id}`,
            error: { code: "NOT_FOUND", message: `没有找到工具输出 ${id}` },
          };
        }
        const total = output.content.length;
        const slice = output.content.slice(offset, offset + limit);
        return {
          ok: true,
          content:
            `工具：${output.toolName}；总长度：${total} 字符；` +
            `当前 offset=${offset}，返回 ${slice.length} 字符。\n\n${slice}`,
        };
      },
    },
  ];
}
