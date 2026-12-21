/**
 * End-to-end API smoke test for the v0.2 milestone.
 *
 * Requires: PostgreSQL + engine (4100) + admin (4300) running.
 * Run: pnpm test:smoke
 */
import assert from "node:assert/strict";
import type {
  BootstrapDto,
  ConversationDto,
  MessageDto,
  RunEvent,
  SendMessageResponse,
  ThreadMessagesDto,
} from "@web-agent/contracts";

const ADMIN_URL = (process.env.ADMIN_URL ?? "http://127.0.0.1:4300").replace(/\/+$/, "");
const ENGINE_URL = (process.env.ENGINE_URL ?? "http://127.0.0.1:4100").replace(/\/+$/, "");
const ENGINE_TOKEN = process.env.ENGINE_INTERNAL_TOKEN ?? "dev-internal-token";
const TERMINAL = new Set(["run.completed", "run.failed", "run.cancelled"]);

let passed = 0;
function ok(name: string, detail = ""): void {
  passed += 1;
  console.log(`  PASS ${name}${detail ? ` — ${detail}` : ""}`);
}

class AdminClient {
  cookie: string | undefined;

  private captureCookie(response: Response): void {
    for (const value of response.headers.getSetCookie()) {
      if (value.startsWith("wa_session=")) {
        this.cookie = value.split(";")[0];
      }
    }
  }

  async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const response = await fetch(`${ADMIN_URL}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    this.captureCookie(response);
    return response;
  }

  async json<T>(method: string, path: string, body?: unknown, expected = 200): Promise<T> {
    const response = await this.request(method, path, body);
    const text = await response.text();
    assert.equal(
      response.status,
      expected,
      `${method} ${path} expected ${expected}, got ${response.status}: ${text.slice(0, 400)}`,
    );
    return (text ? JSON.parse(text) : undefined) as T;
  }
}

interface SseFrame {
  id: string;
  event: RunEvent;
}

async function* sseFrames(response: Response): AsyncGenerator<SseFrame> {
  assert.equal(response.status, 200, `SSE status ${response.status}`);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  assert.ok(response.body, "SSE response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let id = "";
        const data: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (data.length === 0) continue;
        yield { id, event: JSON.parse(data.join("\n")) as RunEvent };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function collectRun(
  client: AdminClient,
  conversationId: string,
  runId: string,
  lastEventId?: string,
): Promise<SseFrame[]> {
  const headers: Record<string, string> = { accept: "text/event-stream" };
  if (lastEventId) headers["last-event-id"] = lastEventId;
  const response = await client.request(
    "GET",
    `/api/conversations/${conversationId}/runs/${runId}/events`,
    undefined,
    headers,
  );
  assert.equal(response.status, 200, `SSE request failed: ${response.status}`);
  const frames: SseFrame[] = [];
  for await (const frame of sseFrames(response)) {
    frames.push(frame);
    if (TERMINAL.has(frame.event.type)) break;
  }
  return frames;
}

function textOf(frames: SseFrame[]): string {
  return frames
    .filter((frame): frame is SseFrame & { event: Extract<RunEvent, { type: "message.delta" }> } =>
      frame.event.type === "message.delta",
    )
    .map((frame) => frame.event.delta)
    .join("");
}

function runIdOf(frames: SseFrame[]): string {
  return frames[0]?.event.runId ?? "";
}

function assertIds(frames: SseFrame[]): void {
  const ids = frames.map((frame) => Number(frame.id));
  assert.ok(ids.every((id) => Number.isSafeInteger(id) && id > 0), "SSE ids must be numeric");
  for (let i = 1; i < ids.length; i += 1) {
    assert.ok(ids[i]! > ids[i - 1]!, "SSE ids must increase");
  }
}

async function main(): Promise<void> {
  /* ---------------------------- health ---------------------------- */
  console.log("== 健康检查 ==");
  const health = (await (await fetch(`${ADMIN_URL}/api/health`)).json()) as {
    status: string;
    engine: string;
  };
  assert.equal(health.status, "ok");
  assert.equal(health.engine, "up");
  ok("admin + engine health");

  /* --------------------------- bootstrap -------------------------- */
  console.log("== 引导与匿名账号 ==");
  const a = new AdminClient();
  const boot = await a.json<BootstrapDto>("GET", "/api/bootstrap");
  assert.ok(a.cookie, "bootstrap should set a session cookie");
  assert.match(boot.user.id, /^usr_/);
  assert.equal(boot.agent.name, "通用助手");
  assert.equal(boot.engine.online, true);
  assert.equal(boot.engine.info?.demoMode, true);
  assert.equal(boot.engine.info?.model, "web-agent-demo");
  ok("bootstrap", `user=${boot.user.id} model=${boot.engine.info?.model}`);

  const initialList = await a.json<{ items: ConversationDto[] }>("GET", "/api/conversations");
  assert.equal(initialList.items.length, 0);

  /* -------------------------- conversation ------------------------ */
  console.log("== 创建对话 + 流式回复 ==");
  const { conversation } = await a.json<{ conversation: ConversationDto }>(
    "POST",
    "/api/conversations",
    {},
    201,
  );
  assert.equal(conversation.title, "新会话");
  ok("conversation created", conversation.id);

  const sent = await a.json<SendMessageResponse>(
    "POST",
    `/api/conversations/${conversation.id}/runs`,
    { content: "你好" },
  );
  assert.ok(sent.runId);
  assert.equal(sent.conversation.title, "你好");
  const frames = await collectRun(a, conversation.id, sent.runId);
  assertIds(frames);
  const types = frames.map((frame) => frame.event.type);
  assert.equal(types[0], "run.started");
  assert.ok(types.filter((type) => type === "message.delta").length > 1, "streaming deltas expected");
  assert.equal(types.at(-1), "run.completed");
  const streamed = textOf(frames);
  assert.match(streamed, /本地演示模型/);
  const completed = frames.at(-1)!.event;
  assert.equal(completed.type, "run.completed");
  assert.ok(completed.usage && completed.usage.totalTokens > 0, "usage should be aggregated");
  ok("streaming SSE", `${frames.length} events, ${streamed.length} chars`);

  const history = await a.json<ThreadMessagesDto>(
    "GET",
    `/api/conversations/${conversation.id}/messages`,
  );
  assert.equal(history.messages.length, 2);
  assert.equal(history.messages[0]!.role, "user");
  assert.equal(history.messages[0]!.content, "你好");
  assert.equal(history.messages[1]!.role, "assistant");
  assert.equal(history.messages[1]!.content, streamed);
  assert.equal(history.messages[1]!.meta?.demoMode, true);
  assert.equal(history.messages[1]!.usage?.totalTokens, completed.usage?.totalTokens);
  assert.equal(history.activeRun, null);
  ok("messages persisted");

  /* ----------------------- SSE cursor replay --------------------- */
  console.log("== SSE Last-Event-ID 重放 ==");
  const first = frames[0]!;
  const replay = await collectRun(a, conversation.id, sent.runId, first.id);
  assertIds(replay);
  assert.ok(Number(replay[0]!.id) > Number(first.id));
  assert.equal(replay.length, frames.length - 1);
  assert.equal(replay.at(-1)!.event.type, "run.completed");
  ok("reconnect resumes after numeric event id");

  /* --------------------------- tool loop ------------------------- */
  console.log("== ReAct 工具循环 ==");
  const timeSent = await a.json<SendMessageResponse>(
    "POST",
    `/api/conversations/${conversation.id}/runs`,
    { content: "现在几点了？" },
  );
  const timeFrames = await collectRun(a, conversation.id, timeSent.runId);
  const started = timeFrames.find((frame) => frame.event.type === "tool.started");
  const finished = timeFrames.find((frame) => frame.event.type === "tool.finished");
  assert.ok(started && started.event.type === "tool.started");
  assert.equal(started.event.name, "get_current_time");
  assert.deepEqual(started.event.arguments, { timezone: "Asia/Shanghai" });
  assert.ok(finished && finished.event.type === "tool.finished");
  assert.equal(finished.event.ok, true);
  assert.equal(timeFrames.at(-1)!.event.type, "run.completed");
  const timeText = textOf(timeFrames);
  assert.match(timeText, /现在是/);
  assert.match(timeText, /get_current_time/);
  const timeHistory = await a.json<ThreadMessagesDto>(
    "GET",
    `/api/conversations/${conversation.id}/messages`,
  );
  assert.equal(timeHistory.messages.length, 4);
  const timeAnswer = timeHistory.messages[3]!;
  assert.equal(timeAnswer.role, "assistant");
  assert.equal(timeAnswer.meta?.tools?.[0]?.name, "get_current_time");
  assert.equal(timeAnswer.meta?.tools?.[0]?.ok, true);
  assert.equal(timeAnswer.meta?.steps, 2);
  ok("get_current_time tool round-trip", `steps=${timeAnswer.meta?.steps}`);

  /* --------------------------- busy + cancel -------------------- */
  console.log("== 会话忙保护 + 中断 ==");
  const longSent = await a.json<SendMessageResponse>(
    "POST",
    `/api/conversations/${conversation.id}/runs`,
    { content: "帮我写一个 TypeScript 防抖函数" },
  );
  const busy = await a.request("POST", `/api/conversations/${conversation.id}/runs`, {
    content: "插队的一条",
  });
  assert.equal(busy.status, 409, `expected 409 while busy, got ${busy.status}`);
  const busyBody = (await busy.json()) as { error?: { code?: string } };
  assert.equal(busyBody.error?.code, "THREAD_BUSY");

  const cancelResponse = await a.request(
    "POST",
    `/api/conversations/${conversation.id}/runs/${longSent.runId}/cancel`,
  );
  assert.equal(cancelResponse.status, 200);
  const cancelledRun = (await a.json<{ run: { status: string } }>(
    "POST",
    `/api/conversations/${conversation.id}/runs/${longSent.runId}/cancel`,
  )).run;
  assert.ok(["running", "cancelled"].includes(cancelledRun.status));
  // Read the SSE stream from the beginning; it must end with run.cancelled.
  let cancelledFrames = await collectRun(a, conversation.id, longSent.runId);
  if (!cancelledFrames.some((frame) => frame.event.type === "run.cancelled")) {
    const after = await collectRun(a, conversation.id, longSent.runId, cancelledFrames.at(-1)?.id);
    cancelledFrames = cancelledFrames.concat(after);
  }
  assert.equal(cancelledFrames.at(-1)?.event.type, "run.cancelled");
  const afterCancel = await a.json<ThreadMessagesDto>(
    "GET",
    `/api/conversations/${conversation.id}/messages`,
  );
  assert.equal(afterCancel.activeRun, null);
  assert.ok(afterCancel.messages.some((m: MessageDto) => m.meta?.interrupted === true));
  ok("THREAD_BUSY + cancel + interrupted partial persisted");

  // The conversation must be usable again after a cancelled run.
  const afterCancelSent = await a.json<SendMessageResponse>(
    "POST",
    `/api/conversations/${conversation.id}/runs`,
    { content: "谢谢" },
  );
  const afterCancelFrames = await collectRun(a, conversation.id, afterCancelSent.runId);
  assert.equal(afterCancelFrames.at(-1)?.event.type, "run.completed");
  ok("conversation usable after cancellation");

  /* ----------------------------- rename -------------------------- */
  console.log("== 重命名 / 隔离 / 删除 ==");
  const renamed = await a.json<{ conversation: ConversationDto }>(
    "PATCH",
    `/api/conversations/${conversation.id}`,
    { title: "重命名后的对话" },
  );
  assert.equal(renamed.conversation.title, "重命名后的对话");
  ok("rename");

  const b = new AdminClient();
  const bootB = await b.json<BootstrapDto>("GET", "/api/bootstrap");
  assert.notEqual(bootB.user.id, boot.user.id);
  const forbidden = await b.request(
    "GET",
    `/api/conversations/${conversation.id}/messages`,
  );
  assert.equal(forbidden.status, 404, "other users must not read messages");
  const forbiddenEvents = await b.request(
    "GET",
    `/api/conversations/${conversation.id}/runs/${sent.runId}/events`,
  );
  assert.equal(forbiddenEvents.status, 404, "other users must not read events");
  const listB = await b.json<{ items: ConversationDto[] }>("GET", "/api/conversations");
  assert.equal(listB.items.length, 0);
  ok("user isolation", `user B=${bootB.user.id}`);

  const deleted = await a.json<{ deleted: boolean }>(
    "DELETE",
    `/api/conversations/${conversation.id}`,
  );
  assert.equal(deleted.deleted, true);
  const gone = await a.request("GET", `/api/conversations/${conversation.id}/messages`);
  assert.equal(gone.status, 404);
  const finalList = await a.json<{ items: ConversationDto[] }>("GET", "/api/conversations");
  assert.equal(finalList.items.length, 0);
  ok("delete conversation");

  /* ---------------------------- devices -------------------------- */
  console.log("== 设备接入端注册/心跳 ==");
  const noToken = await fetch(`${ENGINE_URL}/v1/meta`);
  assert.equal(noToken.status, 401, "engine internal API must require a token");
  const engineHeaders = {
    "content-type": "application/json",
    "x-engine-token": ENGINE_TOKEN,
  };
  const registerResponse = await fetch(`${ENGINE_URL}/v1/devices/register`, {
    method: "POST",
    headers: engineHeaders,
    body: JSON.stringify({
      name: `smoke-device-${Date.now()}`,
      platform: "win32",
      capabilities: ["heartbeat"],
    }),
  });
  assert.equal(registerResponse.status, 201);
  const { device } = (await registerResponse.json()) as { device: { id: string } };
  const heartbeat = await fetch(`${ENGINE_URL}/v1/devices/${device.id}/heartbeat`, {
    method: "POST",
    headers: engineHeaders,
    body: JSON.stringify({ status: "online" }),
  });
  assert.equal(heartbeat.status, 200);
  const devices = (await (
    await fetch(`${ENGINE_URL}/v1/devices`, { headers: { "x-engine-token": ENGINE_TOKEN } })
  ).json()) as { devices: Array<{ id: string; status: string }> };
  assert.equal(devices.devices.find((item) => item.id === device.id)?.status, "online");
  ok("device register + heartbeat", device.id);

  console.log(`\n全部通过：${passed} 项`);
}

try {
  await main();
} catch (error) {
  console.error("\nSMOKE TEST FAILED");
  console.error(error);
  process.exitCode = 1;
}
