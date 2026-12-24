import { createHmac, timingSafeEqual } from "node:crypto";

const TOKEN_PREFIX = "dvt";

function signature(deviceId: string, secret: string): string {
  return createHmac("sha256", secret).update(deviceId).digest("base64url");
}

/**
 * Runner 连接网关时出示的设备凭证：`dvt_<deviceId>.<hmac>`（base64url 里也有 `_`，
 * 所以分隔符用 `.`）。
 * 无状态、可离线校验：引擎签发、网关验证，两边只需共享 DEVICE_TOKEN_SECRET。
 * 吊销靠 engine_devices.revoked_at，不靠令牌本身。
 */
export function issueDeviceToken(deviceId: string, secret: string): string {
  return `${TOKEN_PREFIX}_${deviceId}.${signature(deviceId, secret)}`;
}

/** 校验通过返回 deviceId，否则返回 null。 */
export function verifyDeviceToken(token: string, secret: string): string | null {
  if (!token.startsWith(`${TOKEN_PREFIX}_`)) return null;
  const rest = token.slice(TOKEN_PREFIX.length + 1);
  const separator = rest.indexOf(".");
  if (separator <= 0) return null;
  const deviceId = rest.slice(0, separator);
  const given = Buffer.from(rest.slice(separator + 1));
  const expected = Buffer.from(signature(deviceId, secret));
  if (given.length !== expected.length) return null;
  return timingSafeEqual(given, expected) ? deviceId : null;
}
