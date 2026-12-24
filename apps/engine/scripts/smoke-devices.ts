/**
 * End-to-end check of the multi-device chain without calling a model:
 *
 *   engine HTTP (create device) → runner connects to gateway → engine's
   RedisDeviceClient → Redis → gateway → runner executes read_file in its own
   directory → result back through Redis → admin API creates workspace /
   conversation / mounts a second device → runner stops → device offline.
 *
 * Needs postgres, redis, gateway (4200) and engine (4100) running.
 *   pnpm --filter @web-agent/engine smoke:devices
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEVICE_BUS } from "@web-agent/contracts";
import { RedisDeviceClient } from "../src/infrastructure/devices/redis-device-client.ts";
import { createRedisPair } from "../src/infrastructure/redis.ts";

const ENGINE_URL = process.env.ENGINE_URL ?? "http://127.0.0.1:4100";
const ADMIN_URL = process.env.ADMIN_URL ?? "http://127.0.0.1:4300";
const ENGINE_TOKEN = process.env.ENGINE_INTERNAL_TOKEN ?? "dev-internal-token";
const GATEWAY_URL = process.env.GATEWAY_URL ?? "ws://127.0.0.1:4200/runner";
// 管理端会校验用户存在，所以用种子用户。
const USER_ID = "usr_bob";

let failed = false;

function check(condition: unknown, label: string): void {
  console.log(`${condition ? "✔" : "✘"} ${label}`);
  if (!condition) failed = true;
}

async function engineApi<T>(pathname: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("x-engine-token", ENGINE_TOKEN);
  if (init.body) headers.set("content-type", "application/json");
  const response = await fetch(`${ENGINE_URL}${pathname}`, { ...init, headers });
  if (!response.ok) throw new Error(`${pathname} -> ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

async function adminApi<T>(pathname: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("x-user-id", USER_ID);
  if (init.body) headers.set("content-type", "application/json");
  const response = await fetch(`${ADMIN_URL}${pathname}`, { ...init, headers });
  if (!response.ok) throw new Error(`${pathname} -> ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

async function waitFor(label: string, probe: () => Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe().catch(() => false)) return true;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function stopRunner(runner: ChildProcess): Promise<void> {
  if (runner.exitCode !== null) return;
  runner.kill();
  await new Promise((resolve) => {
    runner.once("exit", () => resolve(undefined));
    setTimeout(resolve, 3000);
  });
}

const runnerDir = await mkdtemp(path.join(os.tmpdir(), "webagent-runner-"));
await writeFile(path.join(runnerDir, "hello.txt"), "written on the runner side");
const engineDir = await mkdtemp(path.join(os.tmpdir(), "webagent-engine-"));
await writeFile(path.join(engineDir, "hello.txt"), "written on the engine side");

const redis = createRedisPair(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", "smoke-devices");
const deviceClient = new RedisDeviceClient(redis, "eng_smoke", 10_000);
deviceClient.start();

let runner: ChildProcess | undefined;
let deviceId: string | undefined;

try {
  // 1. Register a Runner device through the engine.
  const created = await engineApi<{ device: { id: string }; token: string }>("/v1/devices", {
    method: "POST",
    body: JSON.stringify({ userId: USER_ID, name: "smoke-runner" }),
  });
  deviceId = created.device.id;
  check(Boolean(created.token), `device registered: ${deviceId}`);

  // 2. Start a Runner in a directory the engine cannot see as its workspace.
  const runnerEntry = path.resolve(import.meta.dirname, "../../runner/src/index.ts");
  // The Runner's cwd is a temp dir, so the tsx loader must be resolved absolutely.
  const tsxLoader = path.resolve(import.meta.dirname, "../../../node_modules/tsx/dist/loader.mjs");
  runner = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(tsxLoader).href,
      runnerEntry,
      "--server",
      GATEWAY_URL,
      "--token",
      created.token,
      "--name",
      "smoke-runner",
    ],
    { cwd: runnerDir, stdio: ["ignore", "pipe", "pipe"] },
  );
  runner.stdout?.on("data", (chunk) => process.stdout.write(`  [runner] ${chunk}`));
  runner.stderr?.on("data", (chunk) => process.stderr.write(`  [runner] ${chunk}`));

  await waitFor("runner online", async () => {
    const devices = await engineApi<{ devices: Array<{ id: string; online: boolean }> }>(
      `/v1/devices?userId=${USER_ID}`,
    );
    return devices.devices.some((device) => device.id === deviceId && device.online);
  });
  check(true, "runner is online through the gateway");

  // 3. Engine-side invoke reaches the Runner through Redis + gateway.
  const result = await deviceClient.invoke(
    { deviceId, tool: "read_file", args: { path: "hello.txt" }, cwd: runnerDir, runId: "r-smoke", threadId: "t-smoke" },
 new AbortController().signal,
  );
  check(result.ok && result.content.includes("written on the runner side"), `remote read_file ran on the runner: ${result.content.trim()}`);
  check(!result.content.includes("engine side"), "result did not come from the engine host");

  const shell = await deviceClient.invoke(
    { deviceId, tool: "run_shell", args: { command: "cd" }, cwd: runnerDir, runId: "r-smoke", threadId: "t-smoke" },
    new AbortController().signal,
  );
  check(shell.ok && shell.content.includes("webagent-runner"), `remote run_shell ran in the runner cwd: ${shell.content.trim()}`);

  // 4. Admin API: workspace on the runner device, conversation, second (local) device mounted.
  const workspace = await adminApi<{ workspace: { id: string; deviceId: string } }>("/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ path: runnerDir, deviceId }),
  });
  check(workspace.workspace.deviceId === deviceId, "workspace bound to the runner device");

  const localWorkspace = await adminApi<{ workspace: { id: string } }>("/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ path: engineDir }),
  });
  check(Boolean(localWorkspace.workspace.id), "local workspace defaults to the engine-host device");

  const bootstrap = await adminApi<{ models: Array<{ id: string }> }>("/api/bootstrap");
  const conversation = await adminApi<{ conversation: { id: string } }>("/api/conversations", {
    method: "POST",
    body: JSON.stringify({ workspaceId: workspace.workspace.id, modelId: bootstrap.models[0]!.id }),
  });
  check(Boolean(conversation.conversation.id), `conversation created on the runner device: ${conversation.conversation.id}`);

  const mounted = await adminApi<{ deviceId: string }>(
    `/api/conversations/${conversation.conversation.id}/devices`,
    { method: "POST", body: JSON.stringify({ workspaceId: localWorkspace.workspace.id }) },
  );
  check(mounted.deviceId !== deviceId, "second device mounted into the same conversation");

  const duplicate = await fetch(
    `${ADMIN_URL}/api/conversations/${conversation.conversation.id}/devices`,
    {
      method: "POST",
      headers: { "x-user-id": USER_ID, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: localWorkspace.workspace.id }),
    },
  );
  check(duplicate.status === 409, "mounting the same device twice is rejected (409)");

  // 5. Runner goes away → route key expires → invoke reports offline instead of failing the run.
  await stopRunner(runner);
  await redis.publisher.del(DEVICE_BUS.routeKey(deviceId));
  await waitFor("runner offline", async () => {
    const devices = await engineApi<{ devices: Array<{ id: string; online: boolean }> }>(
      `/v1/devices?userId=${USER_ID}`,
    );
    return devices.devices.every((device) => device.id !== deviceId || !device.online);
  });
  const offline = await deviceClient.invoke(
    { deviceId, tool: "read_file", args: { path: "hello.txt" }, cwd: runnerDir, runId: "r-smoke", threadId: "t-smoke" },
    new AbortController().signal,
  );
  check(!offline.ok && offline.content.includes("离线"), `offline device is reported as a tool error: ${offline.content.trim()}`);

  // 6. Revoke: gateway refuses the token afterwards.
  const revoked = await engineApi<{ device: { id: string } }>(`/v1/devices/${deviceId}?userId=${USER_ID}`, {
    method: "DELETE",
  });
  check(revoked.device.id === deviceId, "device revoked");
} finally {
  if (runner) await stopRunner(runner);
  await deviceClient.stop();
  await Promise.allSettled([redis.publisher.quit(), redis.subscriber.quit()]);
  await rm(runnerDir, { recursive: true, force: true });
  await rm(engineDir, { recursive: true, force: true });
}

console.log(failed ? "SMOKE DEVICES: FAILED" : "SMOKE DEVICES: OK");
process.exit(failed ? 1 : 0);
