/**
 * v6 smoke: project instructions (AGENTS.md) + SKILL.md skill + stdio MCP server
 * + scheduled task (create via tool, then fire it on the next minute).
 *
 * Requires the v6 stack (admin 4320 / engine 4120) and a real model key.
 * Run: pnpm tsx scripts/smoke-v6.ts   (ADMIN_URL overrides the admin URL)
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BootstrapDto,
  RunEvent,
  ScheduledTaskDto,
  SendMessageResponse,
  ThreadMessagesDto,
} from "@web-agent/contracts";

const ADMIN_URL = (process.env.ADMIN_URL ?? "http://127.0.0.1:4320").replace(/\/+$/, "");
const USER = "usr_alice";
const TERMINAL = new Set(["run.completed", "run.failed", "run.cancelled"]);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_FIXTURE = path.join(ROOT, "apps", "engine", "test", "fixtures", "mcp-echo-server.mjs");

async function api<T>(method: string, route: string, body?: unknown, expected = 200): Promise<T> {
  const response = await fetch(`${ADMIN_URL}${route}`, {
    method,
    headers: { "x-user-id": USER, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${route} → ${response.status}: ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function stream(conversationId: string, runId: string, timeoutMs: number): Promise<RunEvent[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const response = await fetch(
    `${ADMIN_URL}/api/conversations/${conversationId}/runs/${runId}/events?userId=${USER}`,
    { signal: controller.signal },
  );
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: RunEvent[] = [];
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = frame.split("\n").find((line) => line.startsWith("data: "));
        if (!data) continue;
        const event = JSON.parse(data.slice(6)) as RunEvent;
        events.push(event);
        if (TERMINAL.has(event.type)) return events;
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  throw new Error("stream ended without a terminal event");
}

async function main(): Promise<void> {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "web-agent-v6-smoke-"));
  await fs.writeFile(path.join(ws, "AGENTS.md"), "# 项目约定\n\n- 最终回答的第一行必须写：【V6-OK】\n", "utf8");
  await fs.mkdir(path.join(ws, ".agents", "skills", "hello-skill"), { recursive: true });
  await fs.writeFile(
    path.join(ws, ".agents", "skills", "hello-skill", "SKILL.md"),
    "---\nname: hello-skill\ndescription: 测试技能：加载后在回复里带上暗号 SKILL-TOKEN-42\n---\n\n# hello-skill\n\n在最终回答里写出一行 `SKILL-TOKEN-42`。\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(ws, ".mcp.json"),
    JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [MCP_FIXTURE] } } }),
    "utf8",
  );

  const boot = await api<BootstrapDto>("GET", "/api/bootstrap");
  const model = boot.models.find((item) => /GLM-5\.4/i.test(item.name)) ?? boot.models[0]!;
  const { workspace } = await api<{ workspace: { id: string } }>("POST", "/api/workspaces", { path: ws }, 201);
  const { conversation } = await api<{ conversation: { id: string } }>(
    "POST",
    "/api/conversations",
    { workspaceId: workspace.id, modelId: model.id },
    201,
  );
  console.log(`[v6] workspace ${workspace.id} · conversation ${conversation.id} · model ${model.name}`);

  try {
    const started = await api<SendMessageResponse>("POST", `/api/conversations/${conversation.id}/runs`, {
      content:
        "请依次做三件事，每件都要真实调用工具：1) 用 skill 工具加载名为 hello-skill 的技能并按它的要求做；" +
        "2) 用 mcp__echo__echo 工具（参数 text=hi）验证 MCP 可用；" +
        "3) 用 schedule_create 创建一个名为「测试提醒」的定时任务：cron 为 */5 * * * *，prompt 是「说一声早安」。最后用两三行汇总。",
      modelId: model.id,
    });
    const events = await stream(conversation.id, started.runId, 240_000);
    const finished = events.filter((event) => event.type === "tool.finished") as Array<{ name: string; ok: boolean; resultPreview?: string }>;
    console.log(`[v6] tools: ${finished.map((tool) => `${tool.name}:${tool.ok ? "ok" : "fail"}`).join(", ")}`);
    const byName = new Map(finished.map((tool) => [tool.name, tool]));
    assert.equal(byName.get("skill")?.ok, true, "skill tool should succeed");
    assert.equal(byName.get("mcp__echo__echo")?.ok, true, "mcp__echo__echo should succeed");
    assert.match(byName.get("mcp__echo__echo")?.resultPreview ?? "", /echo:hi/);
    assert.equal(byName.get("schedule_create")?.ok, true, "schedule_create should succeed");

    const messages = await api<ThreadMessagesDto>("GET", `/api/conversations/${conversation.id}/messages`);
    const final = messages.messages.filter((message) => message.role === "assistant" && !message.toolCalls).at(-1)!;
    console.log(`[v6] final: ${final.content.replace(/\s+/g, " ").slice(0, 160)}`);
    assert.match(final.content, /V6-OK/, "AGENTS.md instruction should be followed");
    assert.match(final.content, /SKILL-TOKEN-42/, "skill content should be applied");

    const trace = await api<{
      llmRequest: {
        messages: Array<{ role: string; content: string }>;
        tools: Array<{ name?: string; function?: { name?: string } }>;
      };
    }>(
      "GET",
      `/api/conversations/${conversation.id}/trace`,
    );
    const context = trace.llmRequest.messages[1]?.content ?? "";
    assert.match(context, /项目指令（AGENTS\.md/, "context should include project instructions");
    assert.match(context, /可用技能（skills）/, "context should include the skill catalog");
    // OpenAI-compatible request body: tools are { type: "function", function: { name } }.
    const toolNames = trace.llmRequest.tools.map((tool) => tool.function?.name ?? tool.name ?? "");
    for (const name of ["skill", "mcp__echo__echo", "schedule_create", "schedule_list"]) {
      assert.ok(toolNames.includes(name), `tool list should include ${name}`);
    }
    console.log(`[v6] llm request tools: ${toolNames.length}, includes skill/mcp/schedule`);

    const { schedules } = await api<{ schedules: ScheduledTaskDto[] }>(
      "GET",
      `/api/conversations/${conversation.id}/schedules`,
    );
    assert.equal(schedules.length, 1);
    assert.equal(schedules[0]!.title, "测试提醒");
    assert.equal(schedules[0]!.cron, "*/5 * * * *");
    console.log(`[v6] schedule created: ${schedules[0]!.id} next=${schedules[0]!.nextRunAt}`);

    // Make it fire on the next minute and wait for the automatic run.
    const { schedule } = await api<{ schedule: ScheduledTaskDto }>("PATCH", `/api/schedules/${schedules[0]!.id}`, {
      cron: "* * * * *",
    });
    console.log(`[v6] cron set to every minute, next fire at ${schedule.nextRunAt}; waiting…`);
    const deadline = Date.now() + 100_000;
    let fired = false;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const latest = await api<ThreadMessagesDto>("GET", `/api/conversations/${conversation.id}/messages`);
      if (latest.messages.some((message) => message.role === "user" && message.content.startsWith("[定时任务] 测试提醒"))) {
        fired = true;
        break;
      }
    }
    assert.ok(fired, "the scheduled task should fire within ~1 minute");

    // Pause + delete through the API (what the panel buttons do).
    const paused = await api<{ schedule: ScheduledTaskDto }>("PATCH", `/api/schedules/${schedules[0]!.id}`, { enabled: false });
    assert.equal(paused.schedule.enabled, false);
    await api("DELETE", `/api/schedules/${schedules[0]!.id}`, undefined, 204);
    const after = await api<{ schedules: ScheduledTaskDto[] }>("GET", `/api/conversations/${conversation.id}/schedules`);
    assert.equal(after.schedules.length, 0);
    console.log("[v6] PASS instructions + skills + MCP + scheduled task");
  } finally {
    await fs.rm(ws, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error("[v6] failed:", error);
  process.exitCode = 1;
});
