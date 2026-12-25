/**
 * Smoke test for subagents (real model).
 *
 * Requires the engine (4101) + admin (4301) on the v5 test ports and a real
 * model key. Run: pnpm tsx scripts/smoke-subagents.ts [modelId]
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunEvent, SendMessageResponse, ThreadMessagesDto } from "@web-agent/contracts";

const ADMIN_URL = (process.env.ADMIN_URL ?? "http://127.0.0.1:4301").replace(/\/+$/, "");
const MODEL_ID = process.argv[2] ?? "mdl_alice_glm_glm-5-4";
const USER = "usr_alice";
const TERMINAL = new Set(["run.completed", "run.failed", "run.cancelled"]);
const secret = `zephyr-${Math.random().toString(36).slice(2, 8)}`;

async function api<T>(method: string, route: string, body?: unknown): Promise<T> {
  const response = await fetch(`${ADMIN_URL}${route}`, {
    method,
    headers: { "x-user-id": USER, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${route} → ${response.status}: ${text.slice(0, 300)}`);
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
        if (TERMINAL.has(event.type)) {
          clearTimeout(timer);
          return events;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  throw new Error("stream ended without a terminal event");
}

const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "web-agent-smoke-subagent-"));
await fs.writeFile(path.join(workspaceDir, "notes.txt"), `project codename: ${secret}\n`, "utf8");

const { workspace } = await api<{ workspace: { id: string } }>("POST", "/api/workspaces", {
  path: workspaceDir,
});
const { conversation } = await api<{ conversation: { id: string } }>("POST", "/api/conversations", {
  workspaceId: workspace.id,
  modelId: MODEL_ID,
});

try {
  console.log(`[smoke] conversation ${conversation.id} · model ${MODEL_ID}`);
  const started = await api<SendMessageResponse>("POST", `/api/conversations/${conversation.id}/runs`, {
    content:
      "请严格按步骤做：1) 用 spawn_agent 启动一个子智能体，任务是“读取工作区里的 notes.txt，并把 project codename 的值原样返回”；" +
      "2) 用 wait_agent 等待它完成；3) 你的最终回复只写子智能体报告里的 codename 值，不要加任何其它文字。",
    modelId: MODEL_ID,
  });
  const events = await stream(conversation.id, started.runId, 240_000);
  const terminal = events.at(-1)!;
  const toolNames = events
    .filter((event) => event.type === "tool.started")
    .map((event) => (event as { name: string }).name);
  console.log(`[smoke] tools: ${toolNames.join(", ")}`);
  assert.ok(toolNames.includes("spawn_agent"), "spawn_agent was not called");
  assert.ok(toolNames.includes("wait_agent"), "wait_agent was not called");
  assert.ok(events.some((event) => event.type === "subagent.spawned"), "no subagent.spawned event");
  assert.equal(terminal.type, "run.completed", `terminal=${terminal.type}`);

  const messages = await api<ThreadMessagesDto>("GET", `/api/conversations/${conversation.id}/messages`);
  const final = messages.messages.filter((message) => message.role === "assistant").at(-1)!;
  console.log(`[smoke] final answer: ${final.content.trim().slice(0, 120)}`);
  assert.match(final.content, new RegExp(secret), "parent did not relay the child's answer");
  console.log("[smoke] PASS subagent spawn → wait → relay");
} finally {
  await api("DELETE", `/api/conversations/${conversation.id}`).catch(() => undefined);
  await fs.rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
}