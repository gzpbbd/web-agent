import type { ModelToolSpec } from "../domain/model.ts";
import type { AgentDeviceTarget } from "../domain/system-prompt.ts";
import type {
  ToolContext,
  ToolExecutionResult,
  ToolExecutor,
} from "../domain/tools.ts";
import { DEVICE_TOOL_NAMES } from "../infrastructure/tools/builtin.ts";

/** The device-specific part of a tool call, sent to whatever runs the device. */
export interface DeviceInvokeInput {
  deviceId: string;
  tool: string;
  args: Record<string, unknown>;
  cwd: string;
  runId: string;
  threadId: string;
}

/** Port that reaches a device: in-process for the local device, via the bus for Runner devices. */
export interface DeviceInvokePort {
  invoke(input: DeviceInvokeInput, signal: AbortSignal): Promise<ToolExecutionResult>;
  /** Whether a Runner for this device is currently connected to any gateway. */
  isOnline(deviceId: string): Promise<boolean>;
}

export interface LocalToolSource extends ToolExecutor {
  specs(): ModelToolSpec[];
}

export interface DeviceToolRouterOptions {
  /** Tools executed in this engine process (used for the local device and non-device tools). */
  local: LocalToolSource;
  devices: readonly AgentDeviceTarget[];
  primaryDeviceId: string;
  /** Device ids executed in-process (no Runner involved). */
  localDeviceIds: ReadonlySet<string>;
  /** Reaches devices connected to any gateway instance. */
  remote: DeviceInvokePort;
}

const DEVICE_PARAM_DESCRIPTION =
  "目标设备的名称或 id（见系统提示里的设备列表）；省略时使用主设备。";

function withDeviceParameter(spec: ModelToolSpec): ModelToolSpec {
  const parameters = spec.parameters as { properties?: Record<string, unknown> };
  return {
    ...spec,
    parameters: {
      ...parameters,
      properties: {
        ...(parameters.properties ?? {}),
        device: { type: "string", description: DEVICE_PARAM_DESCRIPTION },
      },
    },
  };
}

/**
 * Routes every tool call to a device.
 *
 * - Device tools (file / shell) read the optional `device` argument, resolve it
 *   against the devices mounted in the thread and run either in-process
 *   (local device) or through the device bus (Runner devices).
 * - Other tools (memory) always run locally against the primary workspace.
 *
 * Unknown or offline devices are reported as tool errors so the model can
 * pick another device instead of failing the whole run.
 */
export class DeviceToolRouter implements ToolExecutor {
  constructor(private readonly options: DeviceToolRouterOptions) {}

  specs(): ModelToolSpec[] {
    return this.options.local
      .specs()
           .map((spec) => (DEVICE_TOOL_NAMES.has(spec.name) ? withDeviceParameter(spec) : spec));
  }

  private resolveDevice(requested: string): AgentDeviceTarget | undefined {
    const wanted = requested.trim().toLowerCase();
    return this.options.devices.find(
      (device) => device.id.toLowerCase() === wanted || device.name.toLowerCase() === wanted,
    );
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolExecutionResult> {
    const { local, devices, primaryDeviceId, localDeviceIds, remote } = this.options;
    const primary =
      devices.find((device) => device.id === primaryDeviceId) ?? devices[0] ?? undefined;

    // Non-device tools keep running locally in the primary workspace.
    if (!DEVICE_TOOL_NAMES.has(name)) {
      const result = await local.execute(name, args, {
        ...ctx,
        workspacePath: primary?.workspacePath ?? ctx.workspacePath,
        deviceId: primary?.id,
        deviceName: primary?.name,
      });
      return { ...result, deviceId: primary?.id };
    }

    const { device, ...rest } = args;
    if (device !== undefined && typeof device !== "string") {
      return { ok: false, content: "device 参数必须是设备名称或设备 id 字符串" };
    }

    const destination =
      typeof device === "string" && device.trim() ? this.resolveDevice(device) : primary;
    if (!destination) {
      const available = devices.map((item) => `${item.name}(${item.id})`).join("、");
      return {
        ok: false,
        content: `未知设备「${String(device)}」。可用设备：${available || "无"}`,
        deviceId: primary?.id,
      };
    }

    const routed: ToolContext = {
      ...ctx,
      workspacePath: destination.workspacePath,
      deviceId: destination.id,
      deviceName: destination.name,
    };
    if (localDeviceIds.has(destination.id)) {
      const result = await local.execute(name, rest, routed);
      return { ...result, deviceId: destination.id };
    }

    try {
      const result = await remote.invoke(
        {
          deviceId: destination.id,
          tool: name,
          args: rest,
          cwd: destination.workspacePath,
          runId: ctx.runId,
          threadId: ctx.threadId,
        },
        ctx.signal,
      );
      return { ...result, deviceId: destination.id };
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return {
        ok: false,
        content: `设备「${destination.name}」调用失败：${
          error instanceof Error ? error.message : String(error)
        }`,
        deviceId: destination.id,
      };
    }
  }
}
