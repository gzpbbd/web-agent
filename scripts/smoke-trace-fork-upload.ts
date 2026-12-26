/**
 * Smoke test for trace export, conversation fork and file upload (real model).
 *
 * Requires the engine (4101) + admin (4301) on the v5 test ports, HTTP_LOG_ENABLED=true
 * and a real model key. Run: pnpm tsx scripts/smoke-trace-fork-upload.ts [modelId]
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AttachmentDto,
  ConversationDto,
  ConversationTraceDto,
  RunEvent,
  SendMessageResponse,
  ThreadMessagesDto,
  WorkspaceDto,
} from "@web-agent/contracts";

const ADMIN_URL = (process.env.ADMIN_URL ?? "http://127.0.0.1:4301").replace(/\/+$/, "");
const MODEL_ID = process.argv[2] ?? "mdl_alice_glm_glm-5-4";
const USER = "usr_alice";
const TERMINAL = new Set(["run.completed", "run.failed", "run.cancelled"]);
const secret = `orbit-${Math.random().toString(36).slice(2, 8)}`;

async function raw(method: string, route: string, body?: unknown, contentType?: string): Promise<Response> {
  return fetch(`${ADMIN_URL}${route}`, {
    method,
    headers: {
      "x-user-id": USER,
      // fetch() sets the multipart boundary itself; never pass a bare content-type for FormData.
      ...(body === undefined || body instanceof FormData
        ? {}
        : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : contentType ? (body as BodyInit) : JSON.stringify(body),
  });
}

async function api<T>(method: string, route: string, body?: unknown, expected = 200): Promise<T> {
  const response = await raw(method, route, body);
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${route}: ${text.slice(0, 400)}`);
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

const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "web-agent-smoke-trace-"));
const { workspace } = await api<{ workspace: WorkspaceDto }>("POST", "/api/workspaces", { path: workspaceDir }, 201);
const { conversation } = await api<{ conversation: ConversationDto }>("POST", "/api/conversations", {
  workspaceId: workspace.id,
  modelId: MODEL_ID,
}, 201);
const created: string[] = [conversation.id];

try {
  // 1. upload
  const form = new FormData();
  form.append(
    "file",
    new Blob([`upload passphrase: ${secret}\n`], { type: "text/plain" }),
    "notes/passwords.txt",
  );
  const uploadResponse = await raw("POST", `/api/conversations/${conversation.id}/attachments`, form, "multipart/form-data");
  const uploadText = await uploadResponse.text();
  assert.equal(uploadResponse.status, 201, uploadText);
  const { attachments } = JSON.parse(uploadText) as { attachments: AttachmentDto[] };
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0]!.filename, "passwords.txt");
  const onDisk = path.join(workspaceDir, attachments[0]!.path);
  assert.match(await fs.readFile(onDisk, "utf8"), new RegExp(secret));
  console.log(`[smoke] upload ok → ${attachments[0]!.path}`);

  // 2. send with attachment, agent reads it
  const started = await api<SendMessageResponse>("POST", `/api/conversations/${conversation.id}/runs`, {
    content: "请用 read_file 读取我上传的附件，然后只回复文件里的 passphrase 值，不要加任何其它文字。",
    modelId: MODEL_ID,
    attachmentIds: [attachments[0]!.id],
  });
  const events = await stream(conversation.id, started.runId, 240_000);
  assert.equal(events.at(-1)!.type, "run.completed");
  const messages = await api<ThreadMessagesDto>("GET", `/api/conversations/${conversation.id}/messages`);
  const userMessage = messages.messages.find((message) => message.role === "user")!;
  assert.match(userMessage.content, /\[附件\]/);
  assert.match(userMessage.content, /\.web-agent\/uploads\//);
  const final = messages.messages.filter((message) => message.role === "assistant" && !message.toolCalls).at(-1)!;
  console.log(`[smoke] answer: ${final.content.trim().slice(0, 80)}`);
  assert.match(final.content, new RegExp(secret));

  // 3. trace
  const trace = await api<ConversationTraceDto>("GET", `/api/conversations/${conversation.id}/trace`);
  assert.equal(trace.runId, started.runId);
  assert.equal(trace.runs.length, 1);
  assert.ok(trace.messages.some((message) => message.role === "tool"), "trace lacks tool steps");
  assert.ok(trace.events.some((event) => event.type === "tool.started"));
  assert.equal(trace.deltaEventCount > 0, true);
  assert.ok(trace.httpLogs.length > 0, "http logs missing (HTTP_LOG_ENABLED?)");
  assert.equal(trace.llmRequest?.source, "http-log");
  assert.equal(trace.llmRequest!.messages[0]!.role, "system");
  assert.match(trace.llmRequest!.messages[0]!.content, /web-agent/);
  console.log(`[smoke] trace: runs=${trace.runs.length} messages=${trace.messages.length} events=${trace.events.length} httpLogs=${trace.httpLogs.length} deltas=${trace.deltaEventCount}`);

  // 4. fork at the user message (1 message copied)
  const forkedAtUser = await api<{ conversation: ConversationDto }>(
    "POST",
    `/api/conversations/${conversation.id}/fork`,
    { throughOrdinal: userMessage.ordinal },
    201,
  );
  created.push(forkedAtUser.conversation.id);
  assert.equal(forkedAtUser.conversation.forkedFromId, conversation.id);
  assert.equal(forkedAtUser.conversation.forkedAtOrdinal, userMessage.ordinal);
  const forkedMessages = await api<ThreadMessagesDto>("GET", `/api/conversations/${forkedAtUser.conversation.id}/messages`);
  assert.equal(forkedMessages.messages.length, 1);
  assert.equal(forkedMessages.messages[0]!.role, "user");
  console.log(`[smoke] fork@user ok → ${forkedAtUser.conversation.id}`);

  // 5. fork the whole history (user + assistant + tool steps)
  const forkedAll = await api<{ conversation: ConversationDto }>(
    "POST",
    `/api/conversations/${conversation.id}/fork`,
    {},
    201,
  );
  created.push(forkedAll.conversation.id);
  assert.match(forkedAll.conversation.title, /分叉/);
  const allMessages = await api<ThreadMessagesDto>("GET", `/api/conversations/${forkedAll.conversation.id}/messages`);
  // /messages hides tool steps; compare against the visible subset of the trace.
  // /messages keeps assistant steps (text + tool calls) but drops raw tool rows.
  const visible = trace.messages.filter((message) => message.role !== "tool");
  assert.equal(allMessages.messages.length, visible.length);
  // Tool steps were copied too: the fork trace must contain them.
  const forkTrace = await api<ConversationTraceDto>("GET", `/api/conversations/${forkedAll.conversation.id}/trace`);
  assert.equal(forkTrace.messages.length, trace.messages.length);
  assert.equal(forkTrace.runId, null);
  assert.equal(allMessages.messages.at(-1)!.content, final.content);

  // 6. invalid boundary → 400
  const invalid = await raw("POST", `/api/conversations/${conversation.id}/fork`, { throughOrdinal: 1 });
  assert.equal(invalid.status, 400);
  console.log("[smoke] PASS upload → run → trace → fork");
} finally {
  for (const id of created) await api("DELETE", `/api/conversations/${id}`).catch(() => undefined);
  await fs.rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
}
