import os from "node:os";
import type { DeviceSetupDto } from "@web-agent/contracts";

/** Public npm package that contains the Runner; keep in sync with apps/runner/scripts/build.mjs. */
export const RUNNER_PACKAGE = "web-agent-runner";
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
 * Everything the device dialog needs to print copy-and-paste Runner commands.
 * `gatewayUrl` is what Runners must connect to: the public wss address when
 * GATEWAY_PUBLIC_URL is configured (internet deployment), otherwise this
 * machine. The LAN address is only a hint for local networks without a public URL.
 */
export function buildDeviceSetup(input: {
  repoRoot: string;
  gatewayPort: number;
  gatewayPublicUrl: string | null;
}): DeviceSetupDto {
  const localUrl = `ws://127.0.0.1:${input.gatewayPort}/runner`;
  const lan = input.gatewayPublicUrl ? null : lanIpv4();
  return {
    runnerPackage: RUNNER_PACKAGE,
    repoRoot: input.repoRoot,
    gatewayUrl: input.gatewayPublicUrl ?? localUrl,
    lanGatewayUrl: lan ? `ws://${lan}:${input.gatewayPort}/runner` : null,
    runnerImage: RUNNER_IMAGE,
  };
}
