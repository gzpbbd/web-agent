import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import WebSocket from "ws";
import type { RunnerInvokeMessage } from "@web-agent/contracts";
import { buildBuiltinTools, ToolError } from "@web-agent/engine/tools";

// Device Runner: a tiny agent installed on a user's computer or a server.
//
// Keeps one outbound WebSocket per connection to the gateway, runs the same
// built-in tools the engine uses (file / shell) inside the requested directory
// and sends the result back. It stores nothing and decides nothing.
//
//   --server ws://host:4200/runner --token dvt_...                # 单个账号
//   --server ws://host:4200/runner --token dvt_a --token dvt_b    # 多个账号（每个 token 一个独立设备）
//   --config runner.json    # { "connections": [{ "server": "...", "token": "...", "name": "..." }] }
//
// 公开 runner（`--isolate-users` / WEBAGENT_RUNNER_ISOLATE_USERS=1）：
//   容器内以 root 运行，但每个账号的工具调用都交给一个以该账号专属 Linux uid 跑的
//   常驻 worker 子进程（<workspace>/<username> 归该 uid 所有，权限相互隔离）。

interface Connection {
  server: string;
  token: string;
  name: string;
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function argumentsOf(name: string): string[] {
  const values: string[] = [];
  process.argv.forEach((value, index) => {
    if (value === `--${name}` && process.argv[index + 1]) values.push(process.argv[index + 1]!);
  });
  return values;
}

/* ------------------------------------------------------------------ */
/*  Tool worker mode: 以某个账号的 uid 运行，通过 stdin/stdout 的 JSON 行收发调用 */
/* ------------------------------------------------------------------ */

interface WorkerRequest {
  id: string;
  tool: string;
  args?: Record<string, unknown>;
  runId?: string;
  threadId?: string;
  workspacePath: string;
  timeoutMs?: number;
}

function runToolWorker(): void {
  const tools = new Map(buildBuiltinTools().map((tool) => [tool.name, tool]));
  const inflight = new Map<string, AbortController>();
  const writeLine = (payload: unknown): void => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const handle = async (request: WorkerRequest): Promise<void> => {
    const startedAt = performance.now();
    const tool = tools.get(request.tool);
    if (!tool) {
      writeLine({ id: request.id, ok: false, content: `设备上没有工具 ${request.tool}`, durationMs: 0 });
      return;
    }
    const controller = new AbortController();
    inflight.set(request.id, controller);
    const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? 60_000);
    try {
      const result = await tool.execute(request.args ?? {}, {
        runId: request.runId ?? "remote",
        threadId: request.threadId ?? "remote",
        workspaceId: "remote",
        workspacePath: request.workspacePath,
        signal: controller.signal,
      });
      writeLine({
        id: request.id,
        ok: result.ok,
        content: result.content,
        durationMs: Math.round(performance.now() - startedAt),
      });
    } catch (error) {
      writeLine({
        id: request.id,
        ok: false,
        content:
          error instanceof ToolError
            ? error.message
            : `设备执行出错: ${error instanceof Error ? error.message : String(error)}`,
        durationMs: Math.round(performance.now() - startedAt),
      });
    } finally {
      clearTimeout(timer);
      inflight.delete(request.id);
    }
  };

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (!line.trim()) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (message.type === "cancel") {
        inflight.get(String(message.id))?.abort();
        continue;
      }
      void handle(message as unknown as WorkerRequest);
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.on("uncaughtException", (error) => {
    console.error("[runner-worker] uncaught:", error);
  });
}

/* ------------------------------------------------------------------ */
/*  Parent mode: WebSocket connections + (optionally) isolated workers  */
/* ------------------------------------------------------------------ */

interface WorkerHandle {
  child: ChildProcess;
  pending: Map<string, (result: { ok: boolean; content: string; durationMs: number }) => void>;
  buffer: string;
}

const isolateUsers = (() => {
  const flag = argument("isolate-users") ?? process.env.WEBAGENT_RUNNER_ISOLATE_USERS;
  return flag === "1" || flag === "true";
})();

const workers = new Map<number, WorkerHandle>();
const preparedWorkspaces = new Set<string>();

function uidForUsername(username: string): number {
  const digest = createHash("sha1").update(username).digest();
  return 21_000 + (digest.readUInt32BE(0) % 20_000);
}

// 入口脚本与 tsx 加载参数都依赖 runner 自己的 cwd（/app/apps/runner），worker 不能把 cwd 换成用户目录。
const WORKER_ENTRY = path.resolve(process.argv[1] ?? ".");
const WORKER_ARGS = process.argv.slice(2).filter((item) => item !== "--tool-worker");

function spawnWorker(uid: number, workspacePath: string): WorkerHandle {
  const child = spawn(process.execPath, [...process.execArgv, WORKER_ENTRY, ...WORKER_ARGS, "--tool-worker"], {
    uid,
    gid: uid,
    cwd: process.cwd(),
    env: { ...process.env, HOME: workspacePath, USER: path.basename(workspacePath), LOGNAME: path.basename(workspacePath) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const handle: WorkerHandle = { child, pending: new Map(), buffer: "" };
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    handle.buffer += chunk;
    let index = handle.buffer.indexOf("\n");
    while (index >= 0) {
      const line = handle.buffer.slice(0, index);
      handle.buffer = handle.buffer.slice(index + 1);
      index = handle.buffer.indexOf("\n");
      if (!line.trim()) continue;
      let message: { id: string; ok: boolean; content: string; durationMs: number };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      const resolve = handle.pending.get(message.id);
      if (resolve) {
        handle.pending.delete(message.id);
        resolve({ ok: message.ok, content: message.content, durationMs: message.durationMs });
      }
    }
  });
  child.stderr!.on("data", (data) => process.stderr.write(`[runner-worker uid=${uid}] ${String(data)}`));
  child.on("exit", () => {
    for (const resolve of handle.pending.values()) {
      resolve({ ok: false, content: "设备执行进程异常退出", durationMs: 0 });
    }
    handle.pending.clear();
    if (workers.get(uid) === handle) workers.delete(uid);
  });
  return handle;
}

/** 准备 <workspace>/<username>：建目录 + 把目录交给该账号的 uid（chown -R，首次）。 */
function prepareWorkspace(workspacePath: string): { uid: number; username: string } {
  const username = path.basename(workspacePath.replace(/[\\/]+$/, "")) || "user";
  const uid = uidForUsername(username);
  try {
    fs.mkdirSync(workspacePath, { recursive: true });
  } catch {
    // already exists / created by another path
  }
  if (!preparedWorkspaces.has(workspacePath)) {
    const result = spawnSync("chown", ["-R", `${uid}:${uid}`, workspacePath], { stdio: "ignore" });
    if (result.status !== 0) {
      console.error(`[runner] chown ${workspacePath} -> ${uid} 失败（隔离模式需要容器内 root）`);
    }
    // 只 chown 不够：默认 mkdir 是 755，别的账号能读。目录归该账号所有且 700 才隔离得住。
    try {
      fs.chmodSync(workspacePath, 0o700);
    } catch {
      // ignore
    }
    preparedWorkspaces.add(workspacePath);
  }
  return { uid, username };
}

function runIsolated(
  invoke: RunnerInvokeMessage,
  controller: AbortController,
): Promise<{ ok: boolean; content: string; durationMs: number }> {
  const { uid } = prepareWorkspace(invoke.cwd);
  let handle = workers.get(uid);
  if (!handle || handle.child.exitCode !== null) {
    handle = spawnWorker(uid, invoke.cwd);
    workers.set(uid, handle);
  }
  const worker = handle;
  return new Promise((resolve) => {
    worker.pending.set(invoke.requestId, resolve);
    controller.signal.addEventListener("abort", () => {
      worker.child.stdin?.write(`${JSON.stringify({ type: "cancel", id: invoke.requestId })}\n`);
    });
    worker.child.stdin?.write(
      `${JSON.stringify({
        id: invoke.requestId,
        tool: invoke.tool,
        args: invoke.args,
        runId: invoke.runId,
        threadId: invoke.threadId,
        workspacePath: invoke.cwd,
        timeoutMs: invoke.timeoutMs,
      })}\n`,
    );
  });
}

/* ------------------------------------------------------------------ */

function loadConnections(): Connection[] {
  const server = argument("server") ?? process.env.WEBAGENT_RUNNER_SERVER ?? "ws://127.0.0.1:4200/runner";
  const runnerName = argument("name") ?? process.env.WEBAGENT_RUNNER_NAME ?? `${os.hostname()} (${process.platform})`;
  const configPath = argument("config") ?? process.env.WEBAGENT_RUNNER_CONFIG;
  if (configPath) {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as
      | Array<{ server?: string; token: string; name?: string }>
      | { connections: Array<{ server?: string; token: string; name?: string }> };
    const list = Array.isArray(raw) ? raw : raw.connections;
    const connections = (list ?? [])
      .filter((item) => item && item.token)
      .map((item, index) => ({
        server: item.server ?? server,
        token: item.token,
        name: item.name ?? (index === 0 ? runnerName : `${runnerName} #${index + 1}`),
      }));
    if (connections.length > 0) return connections;
  }
  const argTokens = argumentsOf("token");
  const envTokens = (process.env.WEBAGENT_RUNNER_TOKEN ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const tokens = argTokens.length > 0 ? argTokens : envTokens;
  if (tokens.length === 0) {
    console.error(
      "用法: --token <设备凭证> [--token 第二个账号…] [--server ws://host:port/runner] [--name 设备名] [--config runner.json] [--isolate-users]",
    );
    process.exit(1);
  }
  return tokens.map((token, index) => ({
    server,
    token,
    name: index === 0 ? runnerName : `${runnerName} #${index + 1}`,
  }));
}

const defaultPath = argument("default-path") ?? process.env.WEBAGENT_RUNNER_DEFAULT_PATH ?? os.homedir();

function backoff(attempt: number): number {
  return Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4)) + Math.random() * 500;
}

function send(socket: WebSocket, payload: Record<string, unknown>): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function connect(connection: Connection): void {
  const tools = new Map(buildBuiltinTools().map((tool) => [tool.name, tool]));
  const inflight = new Map<string, AbortController>();
  let attempt = 0;

  const open = (): void => {
    const ws = new WebSocket(connection.server);
    let heartbeat: NodeJS.Timeout | undefined;

    ws.on("open", () => {
      attempt = 0;
      send(ws, {
        type: "hello",
        token: connection.token,
        name: connection.name,
        platform: process.platform,
        version: process.version,
        defaultPath,
      });
    });

    ws.on("message", async (raw) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message.type === "reject") {
        console.error(`[runner] (${connection.name}) 被网关拒绝: ${String(message.reason)}`);
        ws.close();
        return;
      }
      if (message.type === "welcome") {
        console.log(
          `[runner] (${connection.name}) 已连接网关，设备 ${String(message.deviceId)}${isolateUsers ? "（按账号隔离）" : ""}`,
        );
        heartbeat = setInterval(() => send(ws, { type: "heartbeat" }), 10_000);
        return;
      }
      if (message.type === "cancel") {
        inflight.get(String(message.requestId))?.abort();
        return;
      }
      if (message.type !== "invoke") return;

      const invoke = message as unknown as RunnerInvokeMessage;
      const startedAt = performance.now();

      // v10: 目录浏览（工作区文件夹选择器）。只由引擎的目录接口调用，未注册给模型。
      if (invoke.tool === "list_directory") {
        try {
          const requested = typeof (invoke.args as { path?: unknown } | undefined)?.path === "string"
            ? String((invoke.args as { path?: string }).path).trim()
            : "";
          const start = requested ? path.resolve(requested) : os.homedir();
          const entries = await fs.promises.readdir(start, { withFileTypes: true });
          const directories = entries
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
            .map((entry) => entry.name)
            .sort((a, b) => a.localeCompare(b));
          const parent = path.dirname(start) === start ? null : path.dirname(start);
          send(ws, {
            type: "result",
            requestId: invoke.requestId,
            ok: true,
            content: JSON.stringify({ path: start, parent, home: os.homedir(), directories }),
            durationMs: Math.round(performance.now() - startedAt),
          });
        } catch (error) {
          send(ws, {
            type: "result",
            requestId: invoke.requestId,
            ok: false,
            content: `目录读取失败: ${error instanceof Error ? error.message : String(error)}`,
            durationMs: 0,
          });
        }
        return;
      }

      if (isolateUsers) {
        const controller = new AbortController();
        inflight.set(invoke.requestId, controller);
        const timer = setTimeout(() => controller.abort(), invoke.timeoutMs + 2_000);
        const result = await runIsolated(invoke, controller);
        clearTimeout(timer);
        inflight.delete(invoke.requestId);
        send(ws, { type: "result", requestId: invoke.requestId, ok: result.ok, content: result.content, durationMs: result.durationMs });
        return;
      }

      const tool = tools.get(invoke.tool);
      if (!tool) {
        send(ws, {
          type: "result",
          requestId: invoke.requestId,
          ok: false,
          content: `设备上没有工具 ${invoke.tool}`,
          durationMs: 0,
        });
        return;
      }

      const controller = new AbortController();
      inflight.set(invoke.requestId, controller);
      const timer = setTimeout(() => controller.abort(), invoke.timeoutMs);
      try {
        const result = await tool.execute(invoke.args, {
          runId: invoke.runId,
          threadId: invoke.threadId,
          workspaceId: "remote",
          workspacePath: invoke.cwd,
          signal: controller.signal,
        });
        send(ws, {
          type: "result",
          requestId: invoke.requestId,
          ok: result.ok,
          content: result.content,
          durationMs: Math.round(performance.now() - startedAt),
        });
      } catch (error) {
        send(ws, {
          type: "result",
          requestId: invoke.requestId,
          ok: false,
          // Tool-thrown errors (e.g. WORKSPACE_MISSING) already carry a model-readable message.
          content:
            error instanceof ToolError
              ? error.message
              : `设备执行出错: ${error instanceof Error ? error.message : String(error)}`,
          durationMs: Math.round(performance.now() - startedAt),
        });
      } finally {
        clearTimeout(timer);
        inflight.delete(invoke.requestId);
      }
    });

    ws.on("close", () => {
      if (heartbeat) clearInterval(heartbeat);
      for (const controller of inflight.values()) controller.abort();
      inflight.clear();
      attempt += 1;
      setTimeout(open, backoff(attempt));
    });
    ws.on("error", (error) => {
      console.error(`[runner] (${connection.name}) 连接错误: ${error.message}`);
    });
  };

  open();
}

if (process.argv.includes("--tool-worker")) {
  runToolWorker();
} else {
  const connections = loadConnections();
  console.log(`[runner] 启动 ${connections.length} 个连接${isolateUsers ? "（公开 runner：按账号 uid 隔离）" : ""}`);
  for (const connection of connections) connect(connection);
}
