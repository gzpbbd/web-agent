import type { ToolDefinition } from "../../domain/tools.ts";

const DEFAULT_TIMEZONE = "Asia/Shanghai";

const getCurrentTime: ToolDefinition = {
  name: "get_current_time",
  description:
    "获取当前的日期与时间。返回值包含 ISO 时间和按指定 IANA 时区格式化后的本地时间。",
  parameters: {
    type: "object",
    properties: {
      timezone: {
        type: "string",
        description: "IANA 时区，例如 Asia/Shanghai 或 Europe/Berlin，默认 Asia/Shanghai",
      },
    },
    additionalProperties: false,
  },
  async execute(args) {
    const timezone =
      typeof args.timezone === "string" && args.timezone.trim()
        ? args.timezone.trim()
        : DEFAULT_TIMEZONE;
    const now = new Date();
    try {
      const local = new Intl.DateTimeFormat("zh-CN", {
        timeZone: timezone,
        dateStyle: "full",
        timeStyle: "medium",
      }).format(now);
      const localIso = new Intl.DateTimeFormat("sv-SE", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      })
        .format(now)
        .replace(" ", "T");
      return {
        ok: true,
        content: JSON.stringify({
          timeZone: timezone,
          iso: now.toISOString(),
          local,
          localIso,
        }),
      };
    } catch {
      return { ok: false, content: `无法识别时区：${timezone}` };
    }
  },
};

/**
 * 第一版只开放一个只读的引擎端工具，用来跑通 ReAct 循环。
 * 后续的目录工具、设备工具、MCP / Skill 工具都注册到同一个 ToolRegistry。
 */
export function buildBuiltinTools(): ToolDefinition[] {
  return [getCurrentTime];
}
