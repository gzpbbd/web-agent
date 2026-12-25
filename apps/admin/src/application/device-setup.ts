import os from "node:os";
import type { DeviceSetupDto } from "@web-agent/contracts";

export const RUNNER_IMAGE = "web-agent-runner";

/** First non-loopback IPv4 address, used as a hint for Runners on other machines. */
export function lanIpv4(): string | null {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  return null;
}

/**
 * Everything the device dialog needs to print copy-and-paste Runner commands:
 * the repo path (so `cd <repo> && pnpm ...` works from any directory), the
 * gateway URL for this machine and a LAN alternative for other computers.
 */
export function buildDeviceSetup(input: {
  repoRoot: string;
  gatewayPort: number;
}): DeviceSetupDto {
  const lan = lanIpv4();
  return {
    repoRoot: input.repoRoot,
    gatewayUrl: `ws://127.0.0.1:${input.gatewayPort}/runner`,
    lanGatewayUrl: lan ? `ws://${lan}:${input.gatewayPort}/runner` : null,
    runnerImage: RUNNER_IMAGE,
  };
}
