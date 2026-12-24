import { Redis } from "ioredis";
import { DEVICE_BUS, type DeviceBusRequest, type DeviceInvokeResult } from "@web-agent/contracts";
import type { DbPool } from "@web-agent/database";

/** One live Runner socket and the requests we are waiting on it for. */
export interface RunnerConnection {
  deviceId: string;
  socket: { send: (data: string) => void; close: (code: number, reason: string) => void };
  pending: Map<string, { replyTo: string }>;
}

interface DeviceRow {
  id: string;
  name: string;
  revoked_at: Date | null;
}

/**
 * Tracks which Runner sockets this gateway instance holds and publishes the
 * `device:route:<id>` → gatewayId mapping the engine uses to reach a device.
 * The mapping carries a TTL and is refreshed on a timer, so a crashed gateway
 * disappears from the routing table by itself.
 */
export class RunnerConnections {
  private readonly sockets = new Map<string, RunnerConnection>();
  private refreshTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly pool: DbPool,
    private readonly redis: Redis,
    private readonly gatewayId: string,
    private readonly routeTtlSeconds: number,
  ) {}

  start(intervalMs = 10_000): void {
    this.refreshTimer = setInterval(() => void this.refresh(), intervalMs);
    this.refreshTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    const keys = [...this.sockets.keys()].map((id) => DEVICE_BUS.routeKey(id));
    if (keys.length) await this.redis.del(...keys).catch(() => undefined);
    for (const connection of this.sockets.values()) connection.socket.close(1001, "gateway shutting down");
    this.sockets.clear();
  }

  size(): number {
    return this.sockets.size;
  }

  /** Authenticates a Runner hello and registers its socket. */
  async register(
    deviceId: string,
    socket: RunnerConnection["socket"],
  ): Promise<{ ok: true; deviceName: string } | { ok: false; reason: string }> {
    const result = await this.pool.query<DeviceRow>(
      "SELECT id, name, revoked_at FROM engine_devices WHERE id = $1",
      [deviceId],
    );
    const row = result.rows[0];
    if (!row) return { ok: false, reason: "设备未登记" };
    if (row.revoked_at) return { ok: false, reason: "设备已被吊销" };

    // One live connection per device: a reconnecting Runner replaces the old one.
    const previous = this.sockets.get(deviceId);
    if (previous && previous.socket !== socket) {
      previous.socket.close(4000, "replaced by a newer connection");
    }
    this.sockets.set(deviceId, { deviceId, socket, pending: new Map() });
    await this.redis
      .set(DEVICE_BUS.routeKey(deviceId), this.gatewayId, "EX", this.routeTtlSeconds)
      .catch(() => undefined);
    return { ok: true, deviceName: row.name };
  }

  unregister(deviceId: string, socket: RunnerConnection["socket"]): void {
    const current = this.sockets.get(deviceId);
    if (!current || current.socket !== socket) return;
    this.sockets.delete(deviceId);
    void this.redis.del(DEVICE_BUS.routeKey(deviceId)).catch(() => undefined);
  }

  get(deviceId: string): RunnerConnection | undefined {
    return this.sockets.get(deviceId);
  }

  all(): RunnerConnection[] {
    return [...this.sockets.values()];
  }

  /** Re-arms route TTLs and stamps last_seen_at so the UI can show recency. */
  private async refresh(): Promise<void> {
    const ids = [...this.sockets.keys()];
    if (ids.length === 0) return;
    await Promise.all(
      ids.map((id) =>
        this.redis
          .set(DEVICE_BUS.routeKey(id), this.gatewayId, "EX", this.routeTtlSeconds)
          .catch(() => undefined),
      ),
    );
    await this.pool
      .query("UPDATE engine_devices SET last_seen_at = now() WHERE id = ANY($1::text[])", [ids])
      .catch(() => undefined);
  }
}

/** Handles one bus message published by an engine instance. */
export async function relayBusMessage(
  request: DeviceBusRequest,
  connections: RunnerConnections,
  redis: Redis,
): Promise<void> {
  if (request.type === "cancel") {
    // The cancel only names the request; find which device socket owns it.
    for (const connection of connections.all()) {
      if (!connection.pending.has(request.requestId)) continue;
      connection.pending.delete(request.requestId);
      connection.socket.send(JSON.stringify({ type: "cancel", requestId: request.requestId }));
    }
    return;
  }
  const connection = connections.get(request.deviceId);
  const reply = (result: DeviceInvokeResult) =>
    redis.publish(request.replyTo, JSON.stringify(result)).catch(() => undefined);
  if (!connection) {
    await reply({
      requestId: request.requestId,
      ok: false,
      content: "设备未连接到本网关（路由已过期）",
      durationMs: 0,
    });
    return;
  }
  connection.pending.set(request.requestId, { replyTo: request.replyTo });
  connection.socket.send(
    JSON.stringify({
      type: "invoke" as const,
      requestId: request.requestId,
      tool: request.tool,
      args: request.args,
      cwd: request.cwd,
      timeoutMs: request.timeoutMs,
      runId: request.runId,
      threadId: request.threadId,
    }),
  );
}

/** A Runner reported a result: forward it to the engine inbox that asked. */
export function relayRunnerResult(
  connection: RunnerConnection,
  message: DeviceInvokeResult,
  redis: Redis,
): void {
  const pending = connection.pending.get(message.requestId);
  if (!pending) return;
  connection.pending.delete(message.requestId);
  void redis.publish(pending.replyTo, JSON.stringify(message)).catch(() => undefined);
}
