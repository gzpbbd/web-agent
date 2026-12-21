import { createHash, randomBytes } from "node:crypto";
import type { UserDto } from "@web-agent/contracts";
import { DEFAULT_AGENT } from "../domain/defaults.ts";
import type { AdminStore } from "../infrastructure/admin-store.ts";

export const SESSION_COOKIE = "wa_session";
export const SESSION_TTL_SECONDS = 365 * 24 * 60 * 60;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function readCookie(
  cookieHeader: string | undefined,
  name: string,
): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      const value = part.slice(separator + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return undefined;
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`;
}

export interface AuthResult {
  user: UserDto;
  /** Present only when a fresh guest account + session was created. */
  newToken: string | null;
}

/**
 * First milestone's account layer: passwordless local accounts.
 *
 * The browser gets an HttpOnly session cookie. Each new cookie is backed by a
 * real admin_users row plus an opaque admin_sessions row, so data isolation
 * and the "different users' data" boundary already exist. Password login,
 * email verification and OAuth can be layered on later without changing the
 * conversation APIs.
 */
export class AuthService {
  constructor(private readonly store: AdminStore) {}

  async authenticate(rawCookieHeader: string | undefined): Promise<AuthResult> {
    const existingToken = readCookie(rawCookieHeader, SESSION_COOKIE);
    if (existingToken && existingToken.length >= 20) {
      const user = await this.store.findUserBySession(hashToken(existingToken));
      if (user) return { user, newToken: null };
    }

    const newToken = randomBytes(32).toString("base64url");
    const userId = `usr_${randomBytes(8).toString("hex")}`;
    const agentId = `agt_${randomBytes(8).toString("hex")}`;
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
    const user = await this.store.createGuestAccount({
      userId,
      displayName: "本地用户",
      tokenHash: hashToken(newToken),
      expiresAt,
      agentId,
      agentName: DEFAULT_AGENT.name,
      agentDescription: DEFAULT_AGENT.description,
      systemPrompt: DEFAULT_AGENT.systemPrompt,
    });
    return { user, newToken };
  }
}
