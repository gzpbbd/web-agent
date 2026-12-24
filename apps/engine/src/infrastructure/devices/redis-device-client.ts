import { randomUUID } from "node:crypto";
import {
  DEVICE_BUS,
  type DeviceBusRequest,
  type DeviceInvokeRequest,
  type DeviceInvokeResult,
} from "@web-agent/contracts";
import type { RedisPair } from "../redis.ts";
import type { DeviceInvokeInput, DeviceInvokePort } from "../../application/device-router.ts";

interface PendingCall {
  deviceId: string;
  gatewayId: string;
  resolve: (result: DeviceInvokeResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Reaches devices through the message bus, so any engine node can call any
 * device regardless of which gateway instance holds its Runner connection.
 *
 * 1. Look up `device:route:<deviceId>` → gateway instance id (kept alive by the gateway).
 * 2. PUBLISH the invoke request to that gateway's inbox.
 * 3. Await the result published back to this engine instance's inbox.
 */
export class RedisDeviceClient implements DeviceInvokePort {
  private readonly pending = new Map<string, PendingCall>();
  private readonly inbox: string;

  constructor(
    private readonly redis: RedisPair,
    private readonly engineId: string,
    private readonly timeoutMs: number,
  ) {
    this.inbox = DEVICE_BUS.engineInbox(engineId);
  }

  /** Non-blocking: Redis being down must not stop the engine from starting. */
  start(): void {
    this.redis.subscriber.on("message", (_channel, message) => this.onMessage(message));
    void this.redis.subscriber.subscribe(this.inbox).catch(() => undefined);
  }

  async stop(): Promise<void> {
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error("引擎正在关闭"));
    }
    this.pending.clear();
    await this.redis.subscriber.unsubscribe(this.inbox).catch(() => undefined);
  }

  private onMessage(message: string): void {
    let parsed: Partial<DeviceInvokeResult>;
    try {
      parsed = JSON.parse(message) as Partial<DeviceInvokeResult>;
    } catch {
      return;
    }
    const call = typeof parsed.requestId === "string" ? this.pending.get(parsed.requestId) : undefined;
    if (!call) return;
    clearTimeout(call.timer);
    this.pending.delete(parsed.requestId!);
    if (typeof parsed.ok === "boolean" && typeof parsed.content === "string") {
      call.resolve({
        requestId: parsed.requestId!,
        ok: parsed.ok,
        content: parsed.content,
        durationMs: Number(parsed.durationMs ?? 0),
      });
    } else {
      call.reject(new Error("网关返回了无法识别的结果"));
    }
  }

  async isOnline(deviceId: string): Promise<boolean> {
    try {
      return (await this.redis.publisher.get(DEVICE_BUS.routeKey(deviceId))) !== null;
    } catch {
      return false;
    }
  }

  private async cancel(deviceId: string, gatewayId: string, requestId: string): Promise<void> {
    const request: DeviceBusRequest = { type: "cancel", requestId };
    await this.redis.publisher
      .publish(DEVICE_BUS.gatewayInbox(gatewayId), JSON.stringify(request))
      .catch(() => undefined);
    void deviceId;
  }

  async invoke(
    input: DeviceInvokeInput,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; content: string }> {
    const gatewayId = await this.redis.publisher.get(DEVICE_BUS.routeKey(input.deviceId));
    if (!gatewayId) {
      return {
        ok: false,
        content: `设备离线：该设备的 Runner 当前没有连接到网关。可以稍后重试，或改用其他设备。`,
      };
    }

    const requestId = randomUUID();
    const request: DeviceInvokeRequest = {
      type: "invoke",
      requestId,
      deviceId: input.deviceId,
      tool: input.tool,
      args: input.args,
      cwd: input.cwd,
      timeoutMs: this.timeoutMs,
      runId: input.runId,
      threadId: input.threadId,
      replyTo: this.inbox,
    };

    const result = new Promise<DeviceInvokeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`设备调用超过 ${this.timeoutMs}ms 未返回`));
      }, this.timeoutMs + 2000);
      this.pending.set(requestId, {
        deviceId: input.deviceId,
        gatewayId,
        resolve,
        reject,
        timer,
      });
    });

    const onAbort = () => {
      const call = this.pending.get(requestId);
      if (!call) return;
      clearTimeout(call.timer);
      this.pending.delete(requestId);
      call.reject(new Error("运行已取消"));
      void this.cancel(input.deviceId, gatewayId, requestId);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    try {
      await this.redis.publisher.publish(
        DEVICE_BUS.gatewayInbox(gatewayId),
        JSON.stringify(request),
      );
      const reply = await result;
      return { ok: reply.ok, content: reply.content };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
