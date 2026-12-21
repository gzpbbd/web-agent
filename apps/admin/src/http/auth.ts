import type { FastifyReply, FastifyRequest } from "fastify";
import type { UserDto } from "@web-agent/contracts";
import type { AuthService } from "../application/auth-service.ts";
import { sessionCookie } from "../application/auth-service.ts";

/** Resolves (or lazily creates) the local user and sets an HttpOnly cookie. */
export async function requireUser(
  auth: AuthService,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<UserDto> {
  const result = await auth.authenticate(request.headers.cookie);
  if (result.newToken) reply.header("set-cookie", sessionCookie(result.newToken));
  return result.user;
}
