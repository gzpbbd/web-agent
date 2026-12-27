/**
 * End-to-end smoke test for v1 (real DeepSeek model + real ReAct tool loop).
 *
 * Requires: PostgreSQL + engine (4100) + admin (4300) running and a real
 * DEEPSEEK_API_KEY configured in .env. Run: pnpm test:smoke
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  BootstrapDto,
  ApprovalDto,
  ConversationDto,
  HttpLogDto,
  HttpLogsResponse,
  RunEvent,
  SendMessageResponse,
  ThreadMessagesDto,
  UserDto,
  WorkspaceDto,
} from "@web-agent/contracts";

const ADMIN_URL = (process.env.ADMIN_URL ?? "http://127.0.0.1:4300").replace(/\/+$/, "");
const TERMINAL = new Set(["run.completed", "run.failed", "run.cancelled"]);
const ALICE = "usr_alice";
const BOB = "usr_bob";

let passed = 0;
function ok(name: string, detail = ""): void {
  passed += 1;
  console.log(`  PASS ${name}${detail ? ` — ${detail}` : ""}`);
}

class AdminClient {
  constructor(public readonly userId: string) {}

  async request(
    method: string,
    route: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return fetch(`${ADMIN_URL}${route}`, {
      method,
      headers: {
        "x-user-id": this.userId,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async json<T>(method: string, route: string, body?: unknown, expected = 200): Promise<T> {
    const response = await this.request(method, route, body);
    const text = await response.text();
    assert.equal(
      response.status,
      expected,
      `${method} ${route} expected ${expected}, got ${response.status}: ${text.slice(0, 500)}`,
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
  options: { lastEventId?: string; timeoutMs?: number } = {},
): Promise<SseFrame[]> {
  const headers: Record<string, string> = { accept: "text/event-stream" };
  if (options.lastEventId) headers["last-event-id"] = options.lastEventId;
  const response = await client.request(
    "GET",
    `/api/conversations/${conversationId}/runs/${runId}/events`,
    undefined,
    headers,
  );
  assert.equal(response.status, 200, `SSE request failed: ${response.status}`);
  const frames: SseFrame[] = [];
  const timeout = setTimeout(() => {
    void response.body?.cancel();
  }, options.timeoutMs ?? 300_000);
  try {
    for await (const frame of sseFrames(response)) {
      frames.push(frame);
      if (TERMINAL.has(frame.event.type)) break;
    }
  } finally {
    clearTimeout(timeout);
  }
  assert.ok(
    frames.length > 0 && TERMINAL.has(frames.at(-1)!.event.type),
    `SSE stream did not reach a terminal event: ${frames.map((frame) => frame.event.type).join(", ")}`,
  );
  return frames;
}

function textOf(frames: SseFrame[]): string {
  return frames
    .filter(
      (frame): frame is SseFrame & { event: Extract<RunEvent, { type: "message.delta" }> } =>
        frame.event.type === "message.delta",
    )
    .map((frame) => frame.event.delta)
    .join("");
}

/** Text streamed after the last tool result: the final answer of the run (deltas include step narration too). */
function finalStepText(frames: SseFrame[]): string {
  let lastTool = -1;
  frames.forEach((frame, index) => {
    if (frame.event.type === "tool.finished") lastTool = index;
  });
  return textOf(frames.slice(lastTool + 1));
}

function assertIds(frames: SseFrame[]): void {
  const ids = frames.map((frame) => Number(frame.id));
  assert.ok(ids.every((id) => Number.isSafeInteger(id) && id > 0), "SSE ids must be numeric");
  for (let i = 1; i < ids.length; i += 1) {
    assert.ok(ids[i]! > ids[i - 1]!, "SSE ids must increase");
  }
}

function toolEvents(frames: SseFrame[]): Array<Extract<RunEvent, { type: "tool.finished" }>> {
  return frames.flatMap((frame) =>
    frame.event.type === "tool.finished" ? [frame.event] : [],
  );
}

async function waitForHttpLogs(
  client: AdminClient,
  runId: string,
  timeoutMs = 3000,
): Promise<HttpLogDto[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { logs } = await client.json<HttpLogsResponse>(
      "GET",
      `/api/http-logs?runId=${encodeURIComponent(runId)}`,
    );
    if (logs.length > 0) return logs;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return [];
}

async function waitForApproval(
  client: AdminClient,
  timeoutMs = 15_000,
): Promise<ApprovalDto[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { approvals } = await client.json<{ approvals: ApprovalDto[] }>(
      "GET",
      "/api/approvals",
    );
    if (approvals.length > 0) return approvals;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return [];
}

function printRunDiagnostics(frames: SseFrame[]): void {
  const types = new Map<string, number>();
  for (const frame of frames) types.set(frame.event.type, (types.get(frame.event.type) ?? 0) + 1);
  console.log("    events:", [...types.entries()].map(([type, count]) => `${type}×${count}`).join(", "));
  for (const frame of frames) {
    if (frame.event.type === "tool.finished") {
      console.log(
        `    tool ${frame.event.name}: ok=${frame.event.ok} ${frame.event.durationMs}ms ${frame.event.resultPreview.slice(0, 100).replace(/\s+/g, " ")}`,
      );
    }
    if (frame.event.type === "run.failed") console.log("    run.failed:", frame.event.error);
    if (frame.event.type === "run.completed") {
      console.log(`    usage: ${JSON.stringify(frame.event.usage)}`);
    }
  }
}

async function main(): Promise<void> {
  const health = (await (await fetch(`${ADMIN_URL}/api/health`)).json()) as {
    status: string;
    engine: string;
  };
  assert.equal(health.status, "ok");
  assert.equal(health.engine, "up");
  ok("admin + engine health");

  const alice = new AdminClient(ALICE);
  const bob = new AdminClient(BOB);
  const boot = await alice.json<BootstrapDto>("GET", "/api/bootstrap");
  assert.equal(boot.user.id, ALICE);
  assert.equal(boot.user.username, "alice");
  assert.deepEqual(
    boot.users.map((user: UserDto) => user.username).sort(),
    ["alice"],
    "bootstrap only exposes the signed-in account",
  );
  const aliceModel = boot.models.find((model) => model.model === "deepseek-flash");
  assert.ok(aliceModel, "Alice should have a deepseek-flash model config");
  assert.match(aliceModel.name, /DeepSeek/i);
  assert.match(aliceModel.name, /Flash/i);
  assert.ok(aliceModel.contextWindow >= 32_000, "model should expose its context window");
  assert.equal("apiKey" in aliceModel, false, "model API must never leak apiKey");
  const glmModel = boot.models.find((model) => model.model === "glm-5.2");
  assert.ok(glmModel, "Alice should have a glm-5.2 model config");
  assert.match(glmModel.name, /GLM/i);
  assert.ok(glmModel.contextWindow >= 32_000, "GLM model should expose its context window");
  assert.equal("apiKey" in glmModel, false, "model API must never leak apiKey");
  const rawBoot = await (await alice.request("GET", "/api/bootstrap")).text();
  assert.equal(rawBoot.includes('"apiKey"'), false, "bootstrap JSON must not contain an apiKey field");
  assert.match(aliceModel.apiKeyHint ?? "", /…/, "apiKeyHint must stay masked");
  assert.equal(rawBoot.includes("DEEPSEEK_API_KEY"), false);
  assert.equal(rawBoot.includes("GLM_API_KEY"), false);
  ok(
    "signed-in account + provider catalog models (apiKey hidden)",
    boot.models.map((model) => `${model.model} / ${model.name}`).join(" | "),
  );

  const bootBob = await bob.json<BootstrapDto>("GET", "/api/bootstrap");
  assert.equal(bootBob.user.id, BOB);
  assert.equal(bootBob.user.username, "bob");
  assert.ok(bootBob.models.some((model) => model.model === "deepseek-flash"));
  assert.notEqual(bootBob.models[0]!.id, aliceModel.id, "each user owns a separate model row");
  ok("Bob is isolated from Alice's business data");

  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "webagent-smoke-"));
  try {
    const missingPath = await alice.request("POST", "/api/workspaces", {
      path: path.join(workspaceDir, "does-not-exist"),
    });
    assert.equal(missingPath.status, 400, "workspace path must already be an existing folder");

    const createdWorkspace = await alice.json<{ workspace: WorkspaceDto }>(
      "POST",
      "/api/workspaces",
      { path: workspaceDir },
      201,
    );
    assert.equal(
      path.resolve(createdWorkspace.workspace.path).toLowerCase(),
      path.resolve(workspaceDir).toLowerCase(),
    );
    assert.equal(createdWorkspace.workspace.name, path.basename(workspaceDir));
    const workspace = createdWorkspace.workspace;
    ok("workspace created from an existing path (name defaults to folder name)", workspace.path);

    const renamedWorkspace = await alice.json<{ workspace: WorkspaceDto }>(
      "PATCH",
      `/api/workspaces/${workspace.id}`,
      { name: "Smoke 工作区" },
      200,
    );
    assert.equal(renamedWorkspace.workspace.name, "Smoke 工作区");
    assert.equal(renamedWorkspace.workspace.path, workspace.path);
    ok("workspace name renamed via PATCH (path unchanged)");

    const bobSees = await bob.json<BootstrapDto>("GET", "/api/bootstrap");
    assert.equal(
      bobSees.workspaces.some((item) => item.id === workspace.id),
      false,
      "Bob must not see Alice's workspace",
    );

    const crossModel = await alice.request("POST", "/api/conversations", {
      workspaceId: workspace.id,
      modelId: bootBob.models[0]!.id,
    });
    assert.equal(crossModel.status, 404, "Alice must not use Bob's model row");

    const created = await alice.json<{ conversation: ConversationDto }>(
      "POST",
      "/api/conversations",
      { workspaceId: workspace.id, modelId: aliceModel.id },
      201,
    );
    const conversation = created.conversation;
    assert.equal(conversation.workspaceId, workspace.id);
    assert.equal(conversation.workspacePath, workspace.path);
    assert.equal(conversation.title, "新会话");
    ok("conversation created under workspace", conversation.id);

    const empty = await alice.json<ThreadMessagesDto>(
      "GET",
      `/api/conversations/${conversation.id}/messages`,
    );
    assert.deepEqual(empty.messages, []);
    assert.equal(empty.activeRun, null);

    /* ---------------- real model ReAct run #1: write + read ---------------- */
    console.log("  … calling real DeepSeek model (run 1: write_file -> read_file)");
    const prompt1 =
      "请严格按顺序使用工具完成任务：先调用 write_file 在当前工作区创建 hello.txt，content 写 Hello from web-agent；等工具返回后，再调用 read_file 读取 hello.txt 确认内容。最后用一句中文告诉我结果。";
    const sent1 = await alice.json<SendMessageResponse>(
      "POST",
      `/api/conversations/${conversation.id}/runs`,
      { content: prompt1, modelId: aliceModel.id },
    );
    assert.ok(sent1.runId);
    assert.equal(sent1.conversation.title, prompt1.replace(/\s+/g, " ").slice(0, 28) + "…");
    assert.equal(sent1.conversation.modelId, aliceModel.id);
    const frames1 = await collectRun(alice, conversation.id, sent1.runId);
    assertIds(frames1);
    printRunDiagnostics(frames1);
    const started1 = frames1.find((frame) => frame.event.type === "run.started");
    assert.ok(started1 && started1.event.type === "run.started");
    assert.match(started1.event.model, /DeepSeek|deepseek|Flash/i);
    assert.equal(frames1[0]!.event.type, "run.started");
    assert.equal(frames1.at(-1)!.event.type, "run.completed", "real model run should complete");
    const answer1 = textOf(frames1);
    assert.ok(answer1.trim().length > 0, "assistant should produce a final text answer");

    const finished1 = toolEvents(frames1);
    const writeOk = finished1.some((event) => event.name === "write_file" && event.ok);
    const readOk = finished1.some((event) => event.name === "read_file" && event.ok);
    assert.ok(writeOk, "write_file should have been called and succeed");
    assert.ok(readOk, "read_file should have been called and succeed");
    const hello = await fs.readFile(path.join(workspaceDir, "hello.txt"), "utf8");
    assert.equal(hello.trim(), "Hello from web-agent");
    ok(
      "REAL ReAct loop: DeepSeek called tools and wrote workspace file",
      `${finished1.map((event) => event.name).join(" → ")}`,
    );

    const history1 = await alice.json<ThreadMessagesDto>(
      "GET",
      `/api/conversations/${conversation.id}/messages`,
    );
    assert.equal(history1.messages[0]!.role, "user");
    assert.equal(history1.messages[0]!.content, prompt1);
    // Transcript = user + one row per assistant step (narration + tool calls) + final answer.
    const stepRows1 = history1.messages.filter((message) => message.role === "assistant" && message.toolCalls?.length);
    assert.ok(stepRows1.length >= 1, "assistant step rows with tool calls should be kept in the transcript");
    assert.equal(
      history1.messages.filter((message) => message.role === "tool").length,
      0,
      "raw tool result rows stay out of the transcript",
    );
    assert.equal(history1.messages.length, 1 + stepRows1.length + 1, "user + steps + final answer");
    const ordinals1 = history1.messages.map((message) => message.ordinal);
    assert.deepEqual(ordinals1, [...ordinals1].sort((a, b) => a - b), "transcript is in ordinal order");
    assert.ok(
      stepRows1.every((row) => (row.meta?.tools?.length ?? 0) === row.toolCalls!.length),
      "each step carries its own tool traces",
    );
    const assistant1 = history1.messages[history1.messages.length - 1]!;
    assert.equal(assistant1.role, "assistant");
    // The final assistant message carries only the last step's text; earlier steps' narration
    // lives on their step rows (and is part of the streamed deltas).
    assert.equal(assistant1.content, finalStepText(frames1));
    assert.ok((assistant1.usage?.totalTokens ?? 0) > 0, "usage should be recorded");
    assert.ok((assistant1.meta?.steps ?? 0) >= 2, "ReAct loop should use at least 2 model steps");
    assert.ok(
      assistant1.meta?.tools?.some((tool) => tool.name === "write_file" && tool.ok),
      "tool trace should be persisted on the assistant message",
    );
    assert.equal(history1.activeRun, null);
    ok("messages, usage and tool trace persisted", `steps=${assistant1.meta?.steps}`);

    if (process.env.EXPECT_HTTP_LOG === "1") {
      const logs = await waitForHttpLogs(alice, sent1.runId);
      assert.ok(logs.length >= 1, "HTTP log should be stored for the run");
      const log = logs[0]!;
      assert.equal(log.kind, "llm");
      assert.equal(log.method, "POST");
      assert.match(log.url, /\/chat\/completions$/);
      assert.match(log.requestBody ?? "", /"stream":true/);
      assert.equal(log.responseStatus, 200);
      assert.match(log.responseBody ?? "", /data:/);
      const authorizationKey = Object.keys(log.requestHeaders).find(
        (key) => key.toLowerCase() === "authorization",
      );
      assert.ok(authorizationKey, "request headers should include authorization");
      assert.equal(log.requestHeaders[authorizationKey!], "[redacted]");
      const bobLogs = await bob.json<HttpLogsResponse>(
        "GET",
        `/api/http-logs?runId=${encodeURIComponent(sent1.runId)}`,
      );
      assert.equal(bobLogs.logs.length, 0, "Bob must not read Alice's HTTP logs");
      ok("HTTP request log stored (redacted Authorization, user-scoped API)");
    } else {
      console.log("  SKIP HTTP log assertions (set EXPECT_HTTP_LOG=1 with HTTP_LOG_ENABLED=true)");
    }

    const firstFrame = frames1[0]!;
    const replay = await collectRun(alice, conversation.id, sent1.runId, {
      lastEventId: firstFrame.id,
    });
    assertIds(replay);
    assert.ok(Number(replay[0]!.id) > Number(firstFrame.id));
    assert.equal(replay.length, frames1.length - 1);
    assert.equal(replay.at(-1)!.event.type, "run.completed");
    ok("SSE Last-Event-ID replay resumes after numeric event id");

    // EventSource cannot set x-user-id. The frontend appends ?userId=..., so
    // verify the query-string fallback works without any custom header and
    // still rejects another user's run.
    const eventSourceResponse = await fetch(
      `${ADMIN_URL}/api/conversations/${conversation.id}/runs/${sent1.runId}/events?userId=${ALICE}`,
      { headers: { accept: "text/event-stream" } },
    );
    assert.equal(eventSourceResponse.status, 200, "EventSource-style SSE request without x-user-id");
    let eventSourceTerminal = "";
    for await (const frame of sseFrames(eventSourceResponse)) {
      if (TERMINAL.has(frame.event.type)) {
        eventSourceTerminal = frame.event.type;
        break;
      }
    }
    assert.equal(eventSourceTerminal, "run.completed");
    const wrongUserSse = await fetch(
      `${ADMIN_URL}/api/conversations/${conversation.id}/runs/${sent1.runId}/events?userId=${BOB}`,
      { headers: { accept: "text/event-stream" } },
    );
    assert.equal(wrongUserSse.status, 404, "SSE query user must not bypass ownership");
    await wrongUserSse.body?.cancel();
    ok("EventSource-style SSE auth via userId query (no x-user-id header)");

    /* -------- real model ReAct run #2: search_files + run_shell -------- */
    console.log("  … calling real DeepSeek model (run 2: search_files + run_shell)");
    const prompt2 =
      "请使用工具继续检查 hello.txt：先调用 search_files 搜索关键词 Hello，再调用 run_shell 执行命令输出 hello.txt 的内容。最后用一句中文总结你看到的结果。";
    const sent2 = await alice.json<SendMessageResponse>(
      "POST",
      `/api/conversations/${conversation.id}/runs`,
      { content: prompt2, modelId: aliceModel.id },
    );
    const frames2 = await collectRun(alice, conversation.id, sent2.runId);
    assertIds(frames2);
    printRunDiagnostics(frames2);
    assert.equal(frames2.at(-1)!.event.type, "run.completed", "second real run should complete");
    const finished2 = toolEvents(frames2);
    assert.ok(
      finished2.some((event) => event.name === "search_files" && event.ok),
      "search_files should have been called and succeed",
    );
    assert.ok(
      finished2.some((event) => event.name === "run_shell" && event.ok),
      "run_shell should have been called and succeed",
    );
    const answer2 = textOf(frames2);
    assert.ok(/hello/i.test(answer2), "final answer should mention hello.txt");
    const history2 = await alice.json<ThreadMessagesDto>(
      "GET",
      `/api/conversations/${conversation.id}/messages`,
    );
    assert.equal(history2.messages.filter((message) => message.role === "user").length, 2);
    assert.equal(
      history2.messages.filter((message) => message.role === "assistant" && !message.toolCalls).length,
      2,
      "two final answers, one per run",
    );
    ok(
      "REAL ReAct loop: search_files + run_shell",
      `${finished2.map((event) => event.name).join(" → ")}`,
    );

    if (process.env.EXPECT_COMPACTION === "1") {
      assert.ok(
        frames2.some((frame) => frame.event.type === "context.compacted"),
        "run 2 should emit context.compacted when compaction is forced",
      );
      ok("context compaction emitted a checkpoint event");
    }

    /* -------- real GLM run: provider catalog + OpenAI-compatible endpoint -- */
    console.log("  … calling real GLM model (glm-5.2)");
    const glmConversation = await alice.json<{ conversation: ConversationDto }>(
      "POST",
      "/api/conversations",
      { workspaceId: workspace.id, modelId: glmModel.id },
      201,
    );
    const glmSent = await alice.json<SendMessageResponse>(
      "POST",
      `/api/conversations/${glmConversation.conversation.id}/runs`,
      { content: "请只回复一句中文：GLM 连接成功", modelId: glmModel.id },
    );
    const glmFrames = await collectRun(
      alice,
      glmConversation.conversation.id,
      glmSent.runId,
    );
    assertIds(glmFrames);
    printRunDiagnostics(glmFrames);
    assert.equal(glmFrames.at(-1)!.event.type, "run.completed", "GLM run should complete");
    const glmAnswer = textOf(glmFrames).trim();
    assert.ok(glmAnswer.length > 0, "GLM run should stream a non-empty answer");
    ok("REAL GLM provider: glm-5.2 via OpenAI-compatible endpoint", glmAnswer.slice(0, 40));

    /* -------- long-term memory: save_memory → new conversation recall -------- */
    console.log("  … calling real DeepSeek model (memory: save_memory)");
    const memoryConversation = await alice.json<{ conversation: ConversationDto }>(
      "POST",
      "/api/conversations",
      { workspaceId: workspace.id, modelId: aliceModel.id },
      201,
    );
    const memorySent = await alice.json<SendMessageResponse>(
      "POST",
      `/api/conversations/${memoryConversation.conversation.id}/runs`,
      {
        content: "请调用 save_memory 工具记住：我最喜欢的饮料是乌龙茶。保存成功后只回复“已记住”。",
        modelId: aliceModel.id,
      },
    );
    const memoryFrames = await collectRun(
      alice,
      memoryConversation.conversation.id,
      memorySent.runId,
    );
    assertIds(memoryFrames);
    assert.equal(memoryFrames.at(-1)!.event.type, "run.completed", "memory save run should complete");
    assert.ok(
      toolEvents(memoryFrames).some((event) => event.name === "save_memory" && event.ok),
      "save_memory should be called and succeed",
    );
    ok("REAL memory: save_memory tool stored a workspace memory");

    console.log("  … calling real DeepSeek model (memory: recall in a new conversation)");
    const recallConversation = await alice.json<{ conversation: ConversationDto }>(
      "POST",
      "/api/conversations",
      { workspaceId: workspace.id, modelId: aliceModel.id },
      201,
    );
    const recallSent = await alice.json<SendMessageResponse>(
      "POST",
      `/api/conversations/${recallConversation.conversation.id}/runs`,
      { content: "我最喜欢的饮料是什么？直接回答，不要调用工具。", modelId: aliceModel.id },
    );
    const recallFrames = await collectRun(
      alice,
      recallConversation.conversation.id,
      recallSent.runId,
    );
    assertIds(recallFrames);
    assert.equal(recallFrames.at(-1)!.event.type, "run.completed", "memory recall run should complete");
    const recallAnswer = textOf(recallFrames);
    assert.ok(
      recallAnswer.includes("乌龙茶"),
      `memory should be injected into the new conversation, got: ${recallAnswer.slice(0, 80)}`,
    );
    ok("REAL memory: new conversation recalled the saved memory", recallAnswer.slice(0, 40));

    /* -------- manual approval: write_file waits for the user -------- */
    console.log("  … calling real DeepSeek model (manual approval)");
    const approvalConversation = await alice.json<{ conversation: ConversationDto }>(
      "POST",
      "/api/conversations",
      { workspaceId: workspace.id, modelId: aliceModel.id },
      201,
    );
    await alice.json(
      "PATCH",
      `/api/conversations/${approvalConversation.conversation.id}`,
      { permissionMode: "manual" },
    );
    const approvalSent = await alice.json<SendMessageResponse>(
      "POST",
      `/api/conversations/${approvalConversation.conversation.id}/runs`,
      {
        content: "请调用 write_file 在工作区创建 approval-smoke.txt，内容写 approval ok，然后只回复“完成”。",
        modelId: aliceModel.id,
      },
    );
    const approvals = await waitForApproval(alice);
    assert.equal(approvals.length, 1, "manual mode should create one pending approval");
    assert.equal(approvals[0]!.toolName, "write_file");
    assert.equal(approvals[0]!.status, "pending");
    await alice.json(
      "POST",
      `/api/approvals/${approvals[0]!.id}/decision`,
      { approved: true, reason: "smoke test" },
    );
    const approvalFrames = await collectRun(
      alice,
      approvalConversation.conversation.id,
      approvalSent.runId,
    );
    assertIds(approvalFrames);
    assert.equal(approvalFrames.at(-1)!.event.type, "run.completed");
    await fs.access(path.join(workspaceDir, "approval-smoke.txt"));
    ok("manual approval: write_file waited, was approved, then completed");

    /* --------------------------- user isolation ------------------------ */
    const stolen = await bob.request("GET", `/api/conversations/${conversation.id}/messages`);
    assert.equal(stolen.status, 404, "Bob must not read Alice's conversation");
    const stolenRun = await bob.request(
      "GET",
      `/api/conversations/${conversation.id}/runs/${sent1.runId}/events`,
    );
    assert.equal(stolenRun.status, 404, "Bob must not read Alice's events");
    const stolenSend = await bob.request(
      "POST",
      `/api/conversations/${conversation.id}/runs`,
      { content: "偷看", modelId: bootBob.models[0]!.id },
    );
    assert.equal(stolenSend.status, 404, "Bob must not send to Alice's conversation");
    const bobWorkspaces = await bob.json<BootstrapDto>("GET", "/api/bootstrap");
    assert.equal(
      bobWorkspaces.workspaces.some((item) => item.id === workspace.id),
      false,
    );
    assert.equal(
      bobWorkspaces.conversations.some((item) => item.id === conversation.id),
      false,
    );
    ok("conversation / workspace / model boundaries are user-scoped");

    console.log(`\n全部通过：${passed} 项（真实模型 + 真实工具调用）`);
  } finally {
    await fs.rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

try {
  await main();
} catch (error) {
  console.error("\nSMOKE TEST FAILED");
  if (error instanceof Error) console.error(error.stack ?? error.message);
  else console.error(error);
  process.exitCode = 1;
}
