import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { Redis } from "ioredis";
import { WebSocketServer, type WebSocket } from "ws";
import {
  DEVICE_BUS,
  verifyDeviceToken,
  type DeviceBusRequest,
  type DeviceInvokeResult,
} from "@web-agent/contracts";
import { createPool } from "@web-agent/database";
import { loadGatewayEnv } from "./env.ts";
import { RunnerConnections, relayBusMessage, relayRunnerResult } from "./runner-connections.ts";

const env = loadGatewayEnv();
const gatewayId = `gw_${randomUUID().slice(0, 8)}`;
const pool = createPool(env.databaseUrl, { max: 3, applicationName: "web-agent-gateway" });

const redisOptions = {
  connectionName: "web-agent-gateway",
  maxRetriesPerRequest: 2,
  retryStrategy: (times: number) => Math.min(times * 200, 5000),
};
const publisher = new Redis(env.redisUrl, redisOptions);
const subscriber = new Redis(env.redisUrl, { ...redisOptions, maxRetriesPerRequest: null });
for (const client of [publisher, subscriber]) {
  client.on("error", (error) => console.error(`[gateway] redis: ${error.message}`));
}
const inbox = DEVICE_BUS.gatewayInbox(gatewayId);

const connections = new RunnerConnections(pool, publisher, gatewayId, env.routeTtlSeconds);
connections.start();

const server: Server = createServer((request, response) => {
  if (request.url?.split("?")[0] === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ status: "ok", service: "device-gateway", devices: connections.size() }),
    );
    return;
  }
  response.writeHead(404).end();
});

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (request, socket, head) => {
  if (request.url?.split("?")[0] !== "/runner") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
});

interface RunnerHello {
  type: "hello";
  token: string;
  name?: string;
  platform?: string;
  version?: string;
  defaultPath?: string;
}

interface RunnerResultMessage extends Partial<DeviceInvokeResult> {
  type: "result";
  requestId: string;
}

// Runner protocol (JSON text frames):
//   Runner -> gateway: hello {token, name, platform, version, defaultPath}
//   Gateway -> runner: welcome {deviceId, heartbeatMs} | reject {reason}
//   Gateway -> runner: invoke {requestId, tool, args, cwd, timeoutMs, runId, threadId}
//   Runner -> gateway: result {requestId, ok, content, durationMs}
//   Gateway -> runner: cancel {requestId}
//   Runner -> gateway: heartbeat {}
wss.on("connection", (ws: WebSocket) => {
  let deviceId: string | null = null;
  let authenticated = false;

  ws.on("message", async (raw) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(String(raw)) as Record<string, unknown>;
    } catch {
      return;
    }

    if (!authenticated) {
      if (message.type !== "hello") return;
      const hello = message as unknown as RunnerHello;
      const claimed = verifyDeviceToken(hello.token, env.deviceTokenSecret);
      if (!claimed) {
        ws.send(JSON.stringify({ type: "reject", reason: "设备凭证无效" }));
        ws.close(4001, "invalid device token");
        return;
      }
      const registration = await connections.register(claimed, ws);
      if (!registration.ok) {
        ws.send(JSON.stringify({ type: "reject", reason: registration.reason }));
        ws.close(4002, registration.reason);
        return;
      }
      deviceId = claimed;
      authenticated = true;
      await pool
        .query(
          `UPDATE engine_devices
           SET platform = COALESCE($2, platform), default_path = COALESCE($3, default_path)
           WHERE id = $1`,
          [claimed, hello.platform ?? null, hello.defaultPath ?? null],
        )
        .catch(() => undefined);
      ws.send(JSON.stringify({ type: "welcome", deviceId: claimed, heartbeatMs: 10_000 }));
      console.log(`[gateway] device ${claimed} (${registration.deviceName}) connected`);
      return;
    }

    if (message.type === "result" && deviceId) {
      const connection = connections.get(deviceId);
      if (connection) {
        relayRunnerResult(connection, message as unknown as DeviceInvokeResult, publisher);
      }
    }
  });

  ws.on("close", () => {
    if (deviceId) connections.unregister(deviceId, ws);
  });
  ws.on("error", () => undefined);
});

// Engine -> gateway requests arrive through this instance's Redis inbox.
subscriber.on("message", (channel, body) => {
  if (channel !== inbox) return;
  let request: DeviceBusRequest;
  try {
    request = JSON.parse(body) as DeviceBusRequest;
  } catch {
    return;
  }
  void relayBusMessage(request, connections, publisher);
});
void subscriber.subscribe(inbox).catch(() => undefined);

await new Promise<void>((resolve) => server.listen(env.port, env.host, resolve));
console.log(`[gateway] listening on ws://${env.host}:${env.port}/runner id=${gatewayId}`);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[gateway] ${signal} received, shutting down...`);
  await connections.stop().catch(() => undefined);
  await Promise.allSettled([publisher.quit(), subscriber.quit()]);
  await pool.end().catch(() => undefined);
  wss.close();
  server.close(() => process.exit(0));
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
