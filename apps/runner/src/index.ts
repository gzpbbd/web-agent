import os from "node:os";
import { performance } from "node:perf_hooks";
import WebSocket from "ws";
import type { RunnerInvokeMessage } from "@web-agent/contracts";
import { buildBuiltinTools, ToolError } from "@web-agent/engine/tools";

// Device Runner: a tiny agent installed on a user's computer or a server.
//
// It keeps one outbound WebSocket to the gateway, runs the same built-in tools
// the engine uses (file / shell) inside the requested directory and sends the
// result back. It stores nothing and decides nothing.
//
//   pnpm --filter @web-agent/runner start -- --server ws://127.0.0.1:4200/runner --token dvt_...
function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

// 参数优先；容器里用环境变量更方便（见 apps/runner/Dockerfile）。
const server = argument("server") ?? process.env.WEBAGENT_RUNNER_SERVER ?? "ws://127.0.0.1:4200/runner";
const token = argument("token") ?? process.env.WEBAGENT_RUNNER_TOKEN;
if (!token) {
  console.error("用法: --token <设备凭证> [--server ws://host:port/runner] [--name 设备名]");
  process.exit(1);
}
const runnerName =
  argument("name") ?? process.env.WEBAGENT_RUNNER_NAME ?? `${os.hostname()} (${process.platform})`;
const defaultPath = argument("default-path") ?? process.env.WEBAGENT_RUNNER_DEFAULT_PATH ?? os.homedir();

const tools = new Map(buildBuiltinTools().map((tool) => [tool.name, tool]));
const inflight = new Map<string, AbortController>();

function backoff(attempt: number): number {
  return Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4)) + Math.random() * 500;
}

let attempt = 0;

function send(socket: WebSocket, payload: Record<string, unknown>): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function connect(): void {
  const ws = new WebSocket(server);
  let heartbeat: NodeJS.Timeout | undefined;

  ws.on("open", () => {
    attempt = 0;
    send(ws, {
      type: "hello",
      token,
      name: runnerName,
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
      console.error(`[runner] 被网关拒绝: ${String(message.reason)}`);
      ws.close();
      return;
    }
    if (message.type === "welcome") {
      console.log(`[runner] 已连接网关，设备 ${String(message.deviceId)}`);
      heartbeat = setInterval(() => send(ws, { type: "heartbeat" }), 10_000);
      return;
    }
    if (message.type === "cancel") {
      inflight.get(String(message.requestId))?.abort();
      return;
    }
    if (message.type !== "invoke") return;

    const invoke = message as unknown as RunnerInvokeMessage;
    const tool = tools.get(invoke.tool);
    const startedAt = performance.now();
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
    setTimeout(connect, backoff(attempt));
  });
  ws.on("error", (error) => {
    console.error(`[runner] 连接错误: ${error.message}`);
  });
}

connect();
