/**
 * Complex-task benchmark: have web-agent build a full personal blog
 * (Vue 3 + Vite front end, Express + SQLite/JSON back end) from scratch in an
 * empty workspace, start it locally and close the loop with real HTTP checks.
 *
 * Budget (per the v5 plan): at most 1000 agent steps / 30 minutes, model
 * GLM-5.4 (1M context) by default. A failed run is a harness finding: fix the
 * harness and re-run; each run is recorded under docs/benchmarks/.
 *
 * Requires the v5 test stack (admin 4301 / engine 4101 with AGENT_MAX_STEPS
 * large enough for the budget). Run:
 *   pnpm tsx scripts/benchmark-blog.ts [--model mdl_alice_glm_glm-5-4] [--max-minutes 30]
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { RunEvent, SendMessageResponse } from "@web-agent/contracts";

const ADMIN_URL = (process.env.ADMIN_URL ?? "http://127.0.0.1:4301").replace(/\/+$/, "");
const USER = "usr_alice";
const ROOT = process.cwd();

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback;
}

const MODEL_ID = arg("model", "mdl_alice_glm_glm-5-4");
const MAX_MINUTES = Number(arg("max-minutes", "30"));
const MAX_STEPS = Number(arg("max-steps", "1000"));
const STAMP = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
const OUT_DIR = path.resolve(arg("out", path.join(ROOT, ".local-artifacts", "benchmark", `blog-${STAMP}`)));
const WORKSPACE_DIR = path.join(OUT_DIR, "workspace");
// `localhost` on Windows may resolve to ::1 only (Vite binds the first result);
// every probe therefore goes through the hostname instead of 127.0.0.1.
const API_URL = "http://localhost:3001";
const WEB_URL = "http://localhost:5175";
const VERIFY_ONLY = process.argv.includes("--verify-only");

const TASK = `你是这个工作区里的全栈开发者。请在当前工作区从零实现一个可运行的个人博客网站，并在本地启动、完成验证闭环。

技术栈（必须）：前端 Vue 3 + Vite（可以用 TypeScript）；后端 Node.js + Express；数据持久化用 SQLite（better-sqlite3）或 JSON 文件都可以，但必须持久化到磁盘。
目录结构：web/（前端）、server/（后端）、根目录 README.md。请分别用 npm 初始化，不要使用 pnpm workspace。

功能要求：
1. 首页：文章列表（标题、摘要、日期、标签），点击进入文章详情页（Markdown 渲染，可用 marked）。
2. 后台：/admin 页面需要登录（用户名 admin / 密码 admin123，简单的 session 或 token 都可以），可以新建/编辑/删除文章，正文支持 Markdown。
3. 至少预置 3 篇有内容的中文文章（每篇 200 字以上）。
4. 端口：后端 3001，前端 5175（Vite 通过 proxy 把 /api 转发到后端）。
5. 基本样式：排版清晰、响应式、有导航；不要默认紫色或暗色主题。

工作方式要求：
- 先用 todo_write 列出计划，再逐步实施，每完成一步更新状态。
- 可以用 spawn_agent 并行完成前端和后端，但你自己负责集成、联调和最终验证；等待它们完成后再继续。
- 安装依赖用 run_shell（npm install），耗时命令用 background=true 后台运行并用 read_process 轮询，避免超时。
- 实现完成后，在后台启动后端（端口 3001）和前端（端口 5175）。
- 用 curl 验证：GET /api/posts 返回 200 且包含至少 3 篇文章；GET / 返回 200；GET /admin 返回 200；POST /api/posts 创建一篇新文章后再次 GET /api/posts 能看到它。
- 最后写 README.md（安装、启动、账号、目录说明），并在最终回答里说明：做了什么、如何验证的、如何启动、还有什么不足。`;

interface ToolStat {
  calls: number;
  failures: number;
  durationMs: number;
}

interface Report {
  stamp: string;
  modelId: string;
  conversationId: string;
  runId: string;
  budget: { maxSteps: number; maxMinutes: number };
  outcome: "completed" | "failed" | "cancelled" | "timeout";
  elapsedSeconds: number;
  steps: number;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
  tools: Record<string, ToolStat>;
  subagents: Array<{
    label: string;
    threadId: string;
    steps: number;
    toolCalls: number;
    totalTokens: number | null;
    elapsedSeconds: number | null;
  }>;
  compactions: number;
  approvals: number;
  finalAnswer: string;
  verification: Array<{ name: string; ok: boolean; detail: string }>;
  verificationPassed: number;
  verificationTotal: number;
  harnessNotes: string[];
  finalMessageId: string | null;
}

async function api<T>(method: string, route: string, body?: unknown): Promise<T> {
  const response = await fetch(`${ADMIN_URL}${route}`, {
    method,
    headers: { "x-user-id": USER, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${route} → ${response.status}: ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      let settled = false;
      const hosts = ["127.0.0.1", "::1"];
      const done = (value: boolean) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const tryHost = (index: number) => {
        if (index >= hosts.length) return done(false);
        const socket = net.connect({ port, host: hosts[index]! });
      socket.once("connect", () => {
        socket.destroy();
        done(true);
      });
        socket.once("error", () => tryHost(index + 1));
      };
      tryHost(0);
    });
    if (open) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

async function http(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; json?: unknown; cookies?: string[] }> {
  try {
    const response = await fetch(url, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
      redirect: "manual",
    });
    const text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: response.status, text, json, cookies: response.headers.getSetCookie?.() ?? [] };
  } catch (error) {
    return { status: 0, text: error instanceof Error ? error.message : String(error) };
  }
}

function runLogged(command: string, cwd: string, timeoutMs: number): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, env: { ...process.env, CI: "1" } });
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-20_000);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-20_000);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
  });
}

/** Starts a long-lived process (dev server) detached from the benchmark. */
function startDetached(command: string, cwd: string): ChildProcess | null {
  try {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CI: "1" },
    });
    child.unref();
    return child;
  } catch {
    return null;
  }
}

async function streamRun(conversationId: string, runId: string, maxMinutes: number, onUpdate: (line: string) => void) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), maxMinutes * 60_000);
  const stats = {
    tools: {} as Record<string, ToolStat>,
    subagents: [] as Array<{ label: string; threadId: string }>,
    compactions: 0,
    approvals: 0,
    finalMessageId: null as string | null,
    terminal: null as Extract<RunEvent, { type: "run.completed" | "run.failed" | "run.cancelled" }> | null,
    timedOut: false,
    deltas: 0,
  };
  const startedAt = Date.now();
  try {
    const response = await fetch(
      `${ADMIN_URL}/api/conversations/${conversationId}/runs/${runId}/events?userId=${USER}`,
      { signal: controller.signal },
    );
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let lastLog = Date.now();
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
        if (event.type === "tool.started") {
          (stats.tools[event.name] ??= { calls: 0, failures: 0, durationMs: 0 }).calls += 1;
        } else if (event.type === "tool.finished") {
          const entry = (stats.tools[event.name] ??= { calls: 0, failures: 0, durationMs: 0 });
          if (!event.ok) entry.failures += 1;
          entry.durationMs += event.durationMs;
        } else if (event.type === "subagent.spawned") {
          stats.subagents.push({ label: event.label, threadId: event.childThreadId });
        } else if (event.type === "context.compacted") {
          stats.compactions += 1;
        } else if (event.type === "approval.requested") {
          stats.approvals += 1;
        } else if (event.type === "message.delta") {
          stats.deltas += 1;
        } else if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") {
          stats.terminal = event;
          if (event.type === "run.completed") stats.finalMessageId = event.messageId;
          return { stats, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000) };
        }
        if (Date.now() - lastLog > 15_000) {
          lastLog = Date.now();
          const toolCalls = Object.values(stats.tools).reduce((sum, entry) => sum + entry.calls, 0);
          onUpdate(`${Math.round((Date.now() - startedAt) / 1000)}s · ${toolCalls} tool calls · ${stats.deltas} deltas`);
        }
      }
    }
  } catch (error) {
    if (controller.signal.aborted) stats.timedOut = true;
    else console.error("[bench] stream error:", error);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return { stats, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000) };
}

async function screenshot(url: string, file: string, clickArticle: boolean): Promise<boolean> {
  const result = await runLogged(
    `python scripts/screenshot.py "${url}" "${file}"${clickArticle ? " --click-article" : ""}`,
    ROOT,
    60_000,
  );
  return result.code === 0;
}

/** Aggregates each spawned subagent's own trace so the report shows the full cost. */
async function subagentStats(conversationId: string, children: Array<{ label: string; threadId: string }>): Promise<Report["subagents"]> {
  return Promise.all(
    children.map(async (child) => {
      try {
        const trace = await api<{
          messages: Array<{ role: string; meta: { steps?: number } | null; usage: Report["usage"]; createdAt: string }>;
          events: RunEvent[];
          runs: Array<{ startedAt: string | null; finishedAt: string | null }>;
        }>("GET", `/api/conversations/${conversationId}/subagents/${child.threadId}/trace`);
        const lastStep = [...trace.messages].reverse().find((message) => message.meta?.steps);
        const run = trace.runs.at(-1);
        const elapsed = run?.startedAt && run?.finishedAt ? Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000) : null;
        return {
          ...child,
          steps: lastStep?.meta?.steps ?? 0,
          toolCalls: trace.events.filter((event) => event.type === "tool.finished").length,
          totalTokens: lastStep?.usage?.totalTokens ?? null,
          elapsedSeconds: elapsed,
        };
      } catch {
        return { ...child, steps: 0, toolCalls: 0, totalTokens: null, elapsedSeconds: null };
      }
    }),
  );
}

async function hasDataFile(root: string): Promise<boolean> {
  const serverDir = path.join(root, "server");
  const entries = await fs.readdir(serverDir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.some(
    (entry) =>
      entry.isFile() &&
      !String(entry.parentPath).includes("node_modules") &&
      /\.(db|sqlite|sqlite3|json)$/.test(entry.name) &&
      !/^package(-lock)?\.json$/.test(entry.name),
  );
}

function startScriptOf(dir: string): Promise<string> {
  return fs
    .readFile(path.join(dir, "package.json"), "utf8")
    .then((text) => {
      const pkg = JSON.parse(text) as { scripts?: Record<string, string> };
      return pkg.scripts?.start ?? "node index.js";
    })
    .catch(() => "node index.js");
}

/**
 * Product-level verification of the workspace the agent produced. Works on a
 * fresh run or on an existing directory (`--verify-only`). Pages are served by
 * the Vite dev server, the JSON API by Express; both may listen on IPv4 or
 * IPv6 localhost only, so every probe tries both stacks.
 */
async function verifyWorkspace(
  workspaceDir: string,
  outDir: string,
  harnessNotes: string[],
  check: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  console.log("[bench] verifying workspace…");
  for (const relative of ["README.md", "web/package.json", "server/package.json"]) {
    check(`${relative} 存在`, await fs.stat(path.join(workspaceDir, relative)).then(() => true, () => false), relative);
  }

  const serverDir = path.join(workspaceDir, "server");
  const webDir = path.join(workspaceDir, "web");
  let serverStartedBy = "agent";
  if (!(await waitForPort(3001, 5_000))) {
    // The agent may have stopped the server or never started it; the harness
    // starts it so the product itself can still be verified.
    if (!(await fs.stat(path.join(serverDir, "node_modules")).then(() => true, () => false))) {
      const install = await runLogged("npm install --no-audit --no-fund", serverDir, 300_000);
      harnessNotes.push(`server deps were missing; npm install exit=${install.code}${install.timedOut ? " (timeout)" : ""}`);
    }
    startDetached(await startScriptOf(serverDir), serverDir);
    serverStartedBy = "harness";
    if (!(await waitForPort(3001, 90_000))) {
      harnessNotes.push("server did not listen on 3001 even after the harness ran the start script");
    }
  }
  check("后端在 3001 端口监听", await waitForPort(3001, 2_000), `started by ${serverStartedBy}`);

  const posts = await http("GET", `${API_URL}/api/posts`);
  const postsList = listOf(posts.json);
  check("GET /api/posts 返回 200 且 ≥3 篇文章", posts.status === 200 && postsList.length >= 3, `status=${posts.status} posts=${postsList.length}`);

  const auth = await loginAsAdmin();
  harnessNotes.push(auth.note);
  check("登录 admin / admin123 成功", auth.ok, auth.note);

  const stamp = Date.now().toString(36);
  const payload = {
    title: `Benchmark 文章 ${stamp}`,
    slug: `benchmark-${stamp}`,
    content: "# Benchmark\n\n这是 benchmark 脚本创建的文章。",
    excerpt: "benchmark 创建",
    summary: "benchmark 创建",
    tags: ["benchmark"],
  };
  // A protected write API is the better product decision: try with the admin
  // session first and fall back to an unauthenticated POST.
  const created = auth.ok
    ? await http("POST", `${API_URL}/api/posts`, payload, auth.headers)
    : await http("POST", `${API_URL}/api/posts`, payload);
  let createStatus = created.status;
  let createHeaders = auth.headers;
  if (created.status === 401 || created.status === 403) {
    const retry = await http("POST", `${API_URL}/api/posts`, payload, auth.headers);
    createStatus = retry.status;
  }
  const afterCreate = await http("GET", `${API_URL}/api/posts`, undefined, auth.headers);
  // Servers may drop unknown fields such as slug, so match on the unique stamp.
  const createdVisible = JSON.stringify(afterCreate.json ?? "").includes(stamp);
  check("POST /api/posts 创建文章后列表可见", (createStatus === 200 || createStatus === 201) && createdVisible, `status=${createStatus}${auth.ok ? " (已登录)" : " (匿名)"}`);

  if (serverStartedBy === "harness") {
    // The harness owns the process, so it can restart it to prove persistence.
    if (process.platform === "win32") {
      await runLogged(`for /f "tokens=5" %p in ('netstat -ano ^| findstr ":3001 .*LISTENING"') do taskkill /PID %p /T /F`, workspaceDir, 60_000);
    } else {
      await runLogged(`lsof -ti tcp:3001 | xargs -r kill -9`, workspaceDir, 60_000);
    }
    startDetached(await startScriptOf(serverDir), serverDir);
    await waitForPort(3001, 60_000);
    const restarted = await http("GET", `${API_URL}/api/posts`, undefined, createHeaders);
    check("重启后端后文章仍在（持久化）", JSON.stringify(restarted.json ?? "").includes(stamp), `status=${restarted.status}`);
  } else {
    check("持久化数据文件存在（SQLite / JSON）", await hasDataFile(workspaceDir), "under server/");
  }

  let webStartedBy = "agent";
  if (!(await waitForPort(5175, 5_000))) {
    if (!(await fs.stat(path.join(webDir, "node_modules")).then(() => true, () => false))) {
      const install = await runLogged("npm install --no-audit --no-fund", webDir, 300_000);
      harnessNotes.push(`web deps were missing; npm install exit=${install.code}${install.timedOut ? " (timeout)" : ""}`);
    }
    startDetached("npm run dev", webDir);
    webStartedBy = "harness";
    await waitForPort(5175, 90_000);
  }
  const webHome = await http("GET", WEB_URL);
  check("前端 Vite 服务在 5175 返回 200 HTML", webHome.status === 200 && /<html|<!doctype/i.test(webHome.text), `started by ${webStartedBy}, status=${webHome.status}`);
  const adminPage = await http("GET", `${WEB_URL}/admin`);
  check("GET /admin 返回 200", adminPage.status === 200, `status=${adminPage.status}`);
  const webPosts = await http("GET", `${WEB_URL}/api/posts`);
  check("前端 /api 代理到后端", webPosts.status === 200, `status=${webPosts.status}`);
  const apiRoot = await http("GET", API_URL);
  check("后端 / 可访问（页面或重定向/404 均记录）", apiRoot.status > 0, `status=${apiRoot.status}`);

  const build = await runLogged("npm run build", webDir, 300_000);
  check("前端 npm run build 成功", build.code === 0, `exit=${build.code}${build.timedOut ? " (timeout)" : ""}`);

  const shotsDir = path.join(outDir, "screenshots");
  await fs.mkdir(shotsDir, { recursive: true });
  check("首页截图", await screenshot(WEB_URL, path.join(shotsDir, "home.png"), false), "screenshots/home.png");
  check("文章页截图", await screenshot(WEB_URL, path.join(shotsDir, "article.png"), true), "screenshots/article.png");
  check("后台页截图", await screenshot(`${WEB_URL}/admin`, path.join(shotsDir, "admin.png"), false), "screenshots/admin.png");
  void createHeaders;
}

function listOf(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  if (json && typeof json === "object" && Array.isArray((json as { posts?: unknown[] }).posts)) {
    return (json as { posts: unknown[] }).posts;
  }
  if (json && typeof json === "object" && Array.isArray((json as { data?: unknown[] }).data)) {
    return (json as { data: unknown[] }).data;
  }
  return [];
}

/** Best-effort login against the common endpoint shapes an agent may pick. */
async function loginAsAdmin(): Promise<{ ok: boolean; headers: Record<string, string>; note: string }> {
  const credentials = { username: "admin", password: "admin123" };
  for (const route of ["/api/login", "/api/admin/login", "/api/auth/login", "/api/session", "/login"]) {
    const response = await http("POST", `${API_URL}${route}`, credentials);
    if (response.status < 200 || response.status >= 400) continue;
    const headers: Record<string, string> = {};
    const cookies = response.cookies?.map((cookie) => cookie.split(";")[0]).filter(Boolean) ?? [];
    if (cookies.length) headers.cookie = cookies.join("; ");
    const token = response.json && typeof response.json === "object" ? (response.json as { token?: unknown; access_token?: unknown }).token ?? (response.json as { access_token?: unknown }).access_token : undefined;
    if (typeof token === "string" && token) headers.authorization = `Bearer ${token}`;
    if (!headers.cookie && !headers.authorization) {
      return { ok: false, headers: {}, note: `login ${route} → ${response.status} but no cookie/token returned` };
    }
    return { ok: true, headers, note: `login ${route} → ${response.status} (${headers.cookie ? "cookie" : "bearer"})` };
  }
  return { ok: false, headers: {}, note: "no login endpoint answered 2xx (write API may be unprotected)" };
}
async function main(): Promise<void> {
  if (VERIFY_ONLY) {
    const target = path.resolve(arg("verify-only", ""));
    const harnessNotes: string[] = [];
    const verification: Report["verification"] = [];
    const check = (name: string, ok: boolean, detail: string) => {
      verification.push({ name, ok, detail });
      console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
    };
    await verifyWorkspace(target, path.join(target, ".."), harnessNotes, check);
    const passed = verification.filter((item) => item.ok).length;
    const report = { mode: "verify-only", workspace: target, harnessNotes, verification, verificationPassed: passed, verificationTotal: verification.length };
    await fs.writeFile(path.join(target, "..", "report-verify.json"), JSON.stringify(report, null, 2), "utf8");
    console.log(`[bench] verify-only: ${passed}/${verification.length}`);
    if (passed < verification.length) process.exitCode = 1;
    return;
  }
  await fs.mkdir(WORKSPACE_DIR, { recursive: true });
  const harnessNotes: string[] = [];
  console.log(`[bench] model=${MODEL_ID} budget=${MAX_STEPS} steps / ${MAX_MINUTES} min · workspace=${WORKSPACE_DIR}`);

  const { workspace } = await api<{ workspace: { id: string } }>("POST", "/api/workspaces", { path: WORKSPACE_DIR });
  const { conversation } = await api<{ conversation: { id: string } }>("POST", "/api/conversations", {
    workspaceId: workspace.id,
    modelId: MODEL_ID,
  });
  await api("PATCH", `/api/conversations/${conversation.id}`, {
    permissionMode: "full-access",
    title: `Benchmark · 个人博客 ${STAMP}`,
  });

  const started = await api<SendMessageResponse>("POST", `/api/conversations/${conversation.id}/runs`, {
    content: TASK,
    modelId: MODEL_ID,
  });
  console.log(`[bench] conversation ${conversation.id} · run ${started.runId}`);
  const { stats, elapsedSeconds } = await streamRun(conversation.id, started.runId, MAX_MINUTES, (line) => console.log(`[bench] ${line}`));

  let outcome: Report["outcome"] = "failed";
  if (stats.timedOut) {
    outcome = "timeout";
    await api("POST", `/api/conversations/${conversation.id}/runs/${started.runId}/cancel`).catch(() => undefined);
  } else if (stats.terminal?.type === "run.completed") outcome = "completed";
  else if (stats.terminal?.type === "run.cancelled") outcome = "cancelled";

  const messages = await api<{ messages: Array<{ role: string; content: string; meta: { steps?: number } | null; usage: Report["usage"] }> }>(
    "GET",
    `/api/conversations/${conversation.id}/messages`,
  );
  const finalMessage = messages.messages.filter((message) => message.role === "assistant").at(-1);
  const finalMeta = messages.messages.filter((message) => message.role === "assistant" && message.meta?.steps).at(-1);

  /* ------------------------------ verify ------------------------------ */

  const verification: Report["verification"] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    verification.push({ name, ok, detail });
    console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  };

  await verifyWorkspace(WORKSPACE_DIR, OUT_DIR, harnessNotes, check);


  const report: Report = {
    stamp: STAMP,
    modelId: MODEL_ID,
    conversationId: conversation.id,
    runId: started.runId,
    budget: { maxSteps: MAX_STEPS, maxMinutes: MAX_MINUTES },
    outcome,
    elapsedSeconds,
    steps: finalMeta?.meta?.steps ?? 0,
    usage: finalMeta?.usage ?? null,
    tools: stats.tools,
    subagents: await subagentStats(conversation.id, stats.subagents),
    compactions: stats.compactions,
    approvals: stats.approvals,
    finalAnswer: finalMessage?.content ?? "",
    verification,
    verificationPassed: verification.filter((item) => item.ok).length,
    verificationTotal: verification.length,
    harnessNotes,
    finalMessageId: stats.finalMessageId,
  };
  await fs.writeFile(path.join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2), "utf8");
  await fs.writeFile(path.join(OUT_DIR, "final-answer.md"), report.finalAnswer, "utf8");
  const toolCalls = Object.values(stats.tools).reduce((sum, entry) => sum + entry.calls, 0);
  const subagentTokens = report.subagents.reduce((sum, child) => sum + (child.totalTokens ?? 0), 0);
  const subagentTools = report.subagents.reduce((sum, child) => sum + child.toolCalls, 0);
  console.log(
    `\n[bench] ${outcome} in ${elapsedSeconds}s · parent: steps=${report.steps} toolCalls=${toolCalls} tokens=${report.usage?.totalTokens ?? "?"}` +
      ` · subagents=${report.subagents.length} (toolCalls=${subagentTools} tokens=${subagentTokens})` +
      ` · verification=${report.verificationPassed}/${report.verificationTotal}`,
  );
  console.log(`[bench] report: ${path.join(OUT_DIR, "report.json")}`);
  if (report.verificationPassed < report.verificationTotal) process.exitCode = 1;
}

main().catch((error) => {
  console.error("[bench] failed:", error);
  process.exitCode = 1;
});
