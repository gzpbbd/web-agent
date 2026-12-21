import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const envFile = path.join(ROOT, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const ENGINE_URL = (process.env.ENGINE_URL ?? "http://127.0.0.1:4100").replace(/\/+$/, "");
const TOKEN = process.env.ENGINE_INTERNAL_TOKEN ?? "dev-internal-token";
const DEVICE_NAME = process.env.DEVICE_NAME ?? os.hostname();
const HEARTBEAT_MS = Math.max(1000, Number(process.env.DEVICE_HEARTBEAT_MS ?? 15_000));
const ONCE = process.argv.includes("--once");

interface DeviceDto {
  id: string;
  name: string;
  platform: string;
  capabilities: string[];
  status: string;
  lastSeenAt: string;
}

async function callEngine<T>(method: string, route: string, body?: unknown): Promise<T> {
  const response = await fetch(`${ENGINE_URL}${route}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-engine-token": TOKEN,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`engine ${method} ${route} -> ${response.status}: ${text.slice(0, 300)}`);
  }
  return (await response.json()) as T;
}

async function register(): Promise<DeviceDto> {
  const body = {
    name: DEVICE_NAME,
    platform: process.platform,
    // 第一版只实现了设备注册与心跳；shell / grep / 文件路由到设备的执行器
    // 会在后续里程碑加入，并在此处上报对应 capabilities。
    capabilities: ["heartbeat"],
  };
  const data = await callEngine<{ device: DeviceDto }>("POST", "/v1/devices/register", body);
  return data.device;
}

async function heartbeat(deviceId: string, status: "online" | "offline" = "online"): Promise<void> {
  await callEngine("POST", `/v1/devices/${encodeURIComponent(deviceId)}/heartbeat`, { status });
}

async function main(): Promise<void> {
  let device = await register();
  console.log(`[device-agent] registered as ${device.name} (${device.platform}) id=${device.id}`);
  await heartbeat(device.id);
  console.log(`[device-agent] heartbeat sent · engine=${ENGINE_URL}`);
  if (ONCE) return;

  const timer = setInterval(() => {
    // A failed heartbeat must not crash the device; the next tick retries.
    void heartbeat(device.id)
      .catch(async (error: unknown) => {
        console.warn("[device-agent] heartbeat failed:", error instanceof Error ? error.message : error);
        // The engine keeps devices in PostgreSQL. If the row disappeared,
        // re-register so the device comes back with a valid id.
        try {
          device = await register();
          console.log(`[device-agent] re-registered id=${device.id}`);
        } catch {
          // Engine still offline; try again on the next interval.
        }
      });
  }, HEARTBEAT_MS);

  const shutdown = async () => {
    clearInterval(timer);
    await heartbeat(device.id, "offline").catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

await main().catch((error) => {
  console.error("[device-agent] fatal:", error instanceof Error ? error.message : error);
  process.exit(1);
});
