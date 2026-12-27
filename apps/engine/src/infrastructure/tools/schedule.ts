import type { ScheduledTaskDto, UpdateScheduleInput } from "@web-agent/contracts";
import type { ScheduleService } from "../../application/schedule-service.ts";
import { formatInZone } from "../../domain/cron.ts";
import type { ToolDefinition } from "../../domain/tools.ts";
import type { EngineStore } from "../persistence/store.ts";

function failed(code: string, message: string) {
  return { ok: false, content: message, error: { code, message } };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describe(task: ScheduledTaskDto): string {
  const last = task.lastRunAt
    ? `上次触发：${formatInZone(new Date(task.lastRunAt), task.timezone)}`
    : "上次触发：还没有";
  return (
    `- ${task.id} ｜「${task.title}」｜ ${task.cron}（${task.timezone}）｜ ` +
    `${task.enabled ? "启用" : "已暂停"} ｜ 下次：${formatInZone(new Date(task.nextRunAt), task.timezone)} ｜ ${last}`
  );
}

/**
 * Scheduled-task tools. A task belongs to the current conversation: when it
 * fires, the engine posts a `[定时任务]` message into this thread and starts a
 * normal run (same model / permission mode as when the task was created).
 */
export function buildScheduleTools(store: EngineStore, schedules: ScheduleService): ToolDefinition[] {
  return [
    {
      name: "schedule_create",
      timeoutMs: 10_000,
      description:
        "在当前会话里创建一个定时任务：到点由系统自动在本会话发一条消息并让 agent 执行（适合“每天 9 点汇总”“每周一提醒”等）。cron 为 5 段（分 时 日 月 周，如 0 9 * * 1-5），timezone 为 IANA 时区（默认本机时区）。",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "任务名称（短，用于列表展示）" },
          prompt: { type: "string", description: "到点时发给 agent 的指令（会作为用户消息发到本会话）" },
          cron: { type: "string", description: "5 段 cron：分 时 日 月 周，例如 0 9 * * 1-5" },
          timezone: { type: "string", description: "IANA 时区，例如 Asia/Shanghai；省略则用本机时区" },
        },
        required: ["title", "prompt", "cron"],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
        const cron = typeof args.cron === "string" ? args.cron.trim() : "";
        const timezone = typeof args.timezone === "string" ? args.timezone.trim() : undefined;
        if (!title || !prompt || !cron) return failed("INVALID_ARGS", "title / prompt / cron 都不能为空");
        const run = await store.getRun(ctx.runId);
        if (!run || !run.modelConfig.apiKey) {
          return failed("NO_MODEL", "当前运行没有可用的模型配置，无法创建定时任务");
        }
        try {
          const task = await schedules.create({
            threadId: ctx.threadId,
            title,
            prompt,
            cron,
            timezone,
            modelConfig: run.modelConfig,
            permissionMode: run.permissionMode,
          });
          return {
            ok: true,
            content:
              `已创建定时任务 ${task.id}：「${task.title}」\n` +
              `触发规则：${task.cron}（${task.timezone}）\n` +
              `下次触发：${formatInZone(new Date(task.nextRunAt), task.timezone)}\n` +
              `到点后会在这个会话里自动发一条「[定时任务] ${task.title}」消息并开始执行。`,
          };
        } catch (error) {
          return failed("INVALID_ARGS", `创建失败：${errorText(error)}`);
        }
      },
    },
    {
      name: "schedule_list",
      timeoutMs: 10_000,
      readOnly: true,
      description: "列出当前会话的定时任务（id、名称、cron、时区、状态、下次/上次触发时间）。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute(_args, ctx) {
        const tasks = await schedules.list(ctx.threadId);
        if (tasks.length === 0) return { ok: true, content: "当前会话还没有定时任务。" };
        return { ok: true, content: `当前会话有 ${tasks.length} 个定时任务：\n${tasks.map(describe).join("\n")}` };
      },
    },
    {
      name: "schedule_update",
      timeoutMs: 10_000,
      description:
        "修改当前会话的一个定时任务：可改 title / prompt / cron / timezone，或用 enabled=false 暂停、enabled=true 恢复。",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "schedule_list 返回的任务 id" },
          title: { type: "string" },
          prompt: { type: "string" },
          cron: { type: "string", description: "新的 5 段 cron" },
          timezone: { type: "string" },
          enabled: { type: "boolean", description: "false 暂停 / true 恢复" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) return failed("INVALID_ARGS", "id 不能为空");
        const existing = await store.getScheduledTask(id);
        if (!existing || existing.threadId !== ctx.threadId) {
          return failed("SCHEDULE_NOT_FOUND", `当前会话没有定时任务 ${id}（先用 schedule_list 查看）`);
        }
        const patch: UpdateScheduleInput = {};
        if (typeof args.title === "string" && args.title.trim()) patch.title = args.title.trim();
        if (typeof args.prompt === "string" && args.prompt.trim()) patch.prompt = args.prompt.trim();
        if (typeof args.cron === "string" && args.cron.trim()) patch.cron = args.cron.trim();
        if (typeof args.timezone === "string" && args.timezone.trim()) patch.timezone = args.timezone.trim();
        if (typeof args.enabled === "boolean") patch.enabled = args.enabled;
        try {
          const task = await schedules.update(id, patch);
          if (!task) return failed("SCHEDULE_NOT_FOUND", `定时任务 ${id} 不存在`);
          return { ok: true, content: `已更新定时任务：\n${describe(task)}` };
        } catch (error) {
          return failed("INVALID_ARGS", `更新失败：${errorText(error)}`);
        }
      },
    },
    {
      name: "schedule_delete",
      timeoutMs: 10_000,
      description: "删除当前会话的一个定时任务（不再触发）。",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "schedule_list 返回的任务 id" } },
        required: ["id"],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) return failed("INVALID_ARGS", "id 不能为空");
        const existing = await store.getScheduledTask(id);
        if (!existing || existing.threadId !== ctx.threadId) {
          return failed("SCHEDULE_NOT_FOUND", `当前会话没有定时任务 ${id}`);
        }
        await schedules.remove(id);
        return { ok: true, content: `已删除定时任务 ${id}。` };
      },
    },
  ];
}