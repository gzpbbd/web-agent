import { randomUUID } from "node:crypto";
import type {
  ChangePasswordInput,
  EmailCodeSentDto,
  LoginRequest,
  RegisterRequest,
  ResetPasswordInput,
  UserDto,
} from "@web-agent/contracts";
import { AppError } from "../domain/errors.ts";
import {
  generateEmailCode,
  generateSessionToken,
  hashPassword,
  sha256,
  verifyPassword,
} from "../domain/password.ts";
import type { AdminStore, UserAuthRecord } from "../infrastructure/admin-store.ts";
import type { MailSender } from "../infrastructure/mail.ts";

export interface SessionGrant {
  user: UserDto;
  /** 明文 token（只写进 HttpOnly cookie，服务端只存 sha256）。 */
  token: string;
  expiresAt: Date;
}

const CODE_TTL_MS = 10 * 60_000;
const CODE_RESEND_MS = 60_000;
const CODE_MAX_ATTEMPTS = 5;

/** v9 限流阈值（落库的固定窗口计数，多实例 / 重启都不丢）。 */
const LIMITS = {
  loginIp: { limit: 30, windowSeconds: 300 },
  loginAccount: { limit: 10, windowSeconds: 600 },
  codeEmail: { limit: 5, windowSeconds: 3600 },
  codeIp: { limit: 20, windowSeconds: 3600 },
  registerIp: { limit: 10, windowSeconds: 3600 },
  resetIp: { limit: 10, windowSeconds: 3600 },
} as const;

/**
 * 账号用例：注册（邮箱验证码）、登录（用户名或邮箱 + 密码）、退出、改密码、
 * 忘记密码（邮箱验证码重置）。验证码只存 sha256，会话 token 也只存 sha256。
 * v9：按 IP / 账号限流（admin_rate_limits），关键动作写安全审计事件（admin_security_events）。
 */
export class AuthService {
  constructor(
    private readonly store: AdminStore,
    private readonly mail: MailSender,
    private readonly options: { sessionDays: number; emailDevMode: boolean },
  ) {}

  /* ----------------------------- helpers ---------------------------- */

  private async hitLimit(
    key: string,
    rule: { limit: number; windowSeconds: number },
    scope: string,
    context: { account?: string | null; ip?: string | null } = {},
  ): Promise<void> {
    const result = await this.store.consumeRateLimit(key, rule.limit, rule.windowSeconds);
    if (!result.allowed) {
      await this.store.recordSecurityEvent({
        type: "ratelimit.blocked",
        account: context.account ?? null,
        ip: context.ip ?? null,
        detail: { scope, retryAfterSeconds: result.retryAfterSeconds },
      });
      throw new AppError(429, "RATE_LIMITED", "操作过于频繁，请稍后再试");
    }
  }

  private event(
    type: string,
    input: { userId?: string | null; account?: string | null; ip?: string | null; detail?: Record<string, unknown> | null } = {},
  ): Promise<void> {
    return this.store.recordSecurityEvent({ type, ...input });
  }

  /* --------------------------- email codes -------------------------- */

  private async issueCode(
    email: string,
    purpose: "register" | "reset",
    ip?: string,
  ): Promise<EmailCodeSentDto> {
    // 生产环境没有可用 SMTP 时，不允许再回显验证码（devCode），直接告知暂不可用。
    if (!this.mail.real && !this.options.emailDevMode) {
      throw new AppError(503, "EMAIL_UNAVAILABLE", "邮件服务尚未配置，暂时无法发送验证码");
    }
    const latest = await this.store.latestEmailCode(email, purpose);
    if (latest && Date.now() - latest.createdAt.getTime() < CODE_RESEND_MS) {
      throw new AppError(429, "CODE_TOO_FREQUENT", "验证码刚发送过，请 1 分钟后再试");
    }
    const code = generateEmailCode();
    const expiresAt = new Date(Date.now() + CODE_TTL_MS);
    await this.store.createEmailCode({ email, purpose, codeHash: sha256(code), expiresAt });
    const subject =
      purpose === "register" ? "web-agent 注册验证码" : "web-agent 重置密码验证码";
    const text =
      `你的${purpose === "register" ? "注册" : "重置密码"}验证码是：${code}\n` +
      "10 分钟内有效，请勿转发给他人。如果不是你本人操作，请忽略这封邮件。";
    try {
      await this.mail.send({ to: email, subject, text });
    } catch (error) {
      await this.event("auth.mail.failed", {
        account: email,
        ip: ip ?? null,
        detail: { purpose, message: error instanceof Error ? error.message : String(error) },
      });
      throw new AppError(502, "MAIL_SEND_FAILED", "验证码邮件发送失败，请稍后再试");
    }
    await this.event("auth.code.sent", { account: email, ip: ip ?? null, detail: { purpose } });
    return {
      ok: true,
      expiresInSeconds: CODE_TTL_MS / 1000,
      ...(this.mail.real ? {} : { devCode: code }),
    };
  }

  /** 注册：给未注册的邮箱发验证码。 */
  async requestRegisterCode(email: string, ip?: string): Promise<EmailCodeSentDto> {
    await this.hitLimit(`code:ip:${ip ?? "unknown"}`, LIMITS.codeIp, "code-ip", { account: email, ip });
    await this.hitLimit(`code:email:${email}`, LIMITS.codeEmail, "code-email", { account: email, ip });
    const existing = await this.store.findUserByEmail(email);
    if (existing) throw new AppError(409, "EMAIL_TAKEN", "这个邮箱已经注册过了，可以直接登录");
    return this.issueCode(email, "register", ip);
  }

  /** 忘记密码：给已注册的邮箱发重置验证码（邮箱不存在也返回成功，避免枚举账号）。 */
  async requestResetCode(email: string, ip?: string): Promise<EmailCodeSentDto> {
    await this.hitLimit(`code:ip:${ip ?? "unknown"}`, LIMITS.codeIp, "code-ip", { account: email, ip });
    const existing = await this.store.findUserByEmail(email);
    if (!existing) return { ok: true, expiresInSeconds: CODE_TTL_MS / 1000 };
    await this.hitLimit(`code:email:${email}`, LIMITS.codeEmail, "code-email", { account: email, ip });
    return this.issueCode(email, "reset", ip);
  }

  private async verifyCode(email: string, purpose: "register" | "reset", code: string): Promise<void> {
    const record = await this.store.latestEmailCode(email, purpose);
    if (!record || record.consumedAt || record.expiresAt.getTime() <= Date.now()) {
      throw new AppError(400, "CODE_INVALID", "验证码不正确或已过期，请重新获取");
    }
    if (record.attempts >= CODE_MAX_ATTEMPTS) {
      throw new AppError(429, "CODE_TOO_MANY_ATTEMPTS", "验证码尝试次数过多，请重新获取");
    }
    if (record.codeHash !== sha256(code)) {
      await this.store.recordEmailCodeAttempt(record.id);
      throw new AppError(400, "CODE_INVALID", "验证码不正确");
    }
    await this.store.consumeEmailCode(record.id);
  }

  /* ----------------------------- sessions --------------------------- */

  private async grantSession(user: UserDto): Promise<SessionGrant> {
    const token = generateSessionToken();
    const expiresAt = new Date(Date.now() + this.options.sessionDays * 24 * 60 * 60 * 1000);
    await this.store.createSession({ id: sha256(token), userId: user.id, expiresAt });
    return { user, token, expiresAt };
  }

  async sessionUser(token: string | null | undefined): Promise<UserDto | null> {
    if (!token) return null;
    return this.store.findSessionUser(sha256(token));
  }

  async logout(token: string | null | undefined): Promise<void> {
    if (token) await this.store.deleteSession(sha256(token));
  }

  /* ------------------------------ register -------------------------- */

  async register(input: RegisterRequest, ip?: string): Promise<SessionGrant> {
    await this.hitLimit(`register:ip:${ip ?? "unknown"}`, LIMITS.registerIp, "register-ip", { account: input.email, ip });
    const emailTaken = await this.store.findUserByEmail(input.email);
    if (emailTaken) throw new AppError(409, "EMAIL_TAKEN", "这个邮箱已经注册过了，可以直接登录");
    const usernameTaken = await this.store.findUserForLogin(input.username);
    if (usernameTaken) throw new AppError(409, "USERNAME_TAKEN", "这个用户名已被使用，换一个试试");
    await this.verifyCode(input.email, "register", input.code);

    const created = await this.store.createUser({
      id: `usr_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
      username: input.username,
      displayName: input.username,
      email: input.email,
      passwordHash: hashPassword(input.password),
    });
    if (!created) throw new AppError(409, "USER_EXISTS", "用户名或邮箱已被占用");
    await this.event("auth.register", { userId: created.id, account: created.username, ip: ip ?? null });
    return this.grantSession(created);
  }

  /* -------------------------------- login --------------------------- */

  async login(input: LoginRequest, ip?: string): Promise<SessionGrant> {
    const accountKey = input.account.trim().toLowerCase();
    await this.hitLimit(`login:ip:${ip ?? "unknown"}`, LIMITS.loginIp, "login-ip", { account: accountKey, ip });
    const gate = await this.store.consumeRateLimit(`login:acct:${accountKey}`, LIMITS.loginAccount.limit, LIMITS.loginAccount.windowSeconds);
    if (!gate.allowed) {
      await this.event("auth.login.blocked", { account: accountKey, ip: ip ?? null });
      throw new AppError(429, "LOGIN_TOO_MANY_ATTEMPTS", "登录失败次数过多，请 10 分钟后再试");
    }
    const user: UserAuthRecord | null = await this.store.findUserForLogin(input.account);
    if (!user || !verifyPassword(input.password, user.passwordHash)) {
      await this.event("auth.login.failed", { account: accountKey, ip: ip ?? null });
      throw new AppError(401, "BAD_CREDENTIALS", "用户名/邮箱或密码不正确");
    }
    await this.store.resetRateLimit(`login:acct:${accountKey}`);
    await this.event("auth.login.ok", { userId: user.id, account: user.username, ip: ip ?? null });
    // 注意：user 是带 passwordHash 的登录记录，绝不能原样返回给前端。
    return this.grantSession({
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      email: user.email,
      emailVerified: user.emailVerified,
      role: user.role,
      createdAt: user.createdAt,
    });
  }

  /* ---------------------------- passwords --------------------------- */

  async changePassword(userId: string, input: ChangePasswordInput): Promise<void> {
    const user = await this.store.findUserAuthById(userId);
    if (!user) throw new AppError(404, "USER_NOT_FOUND", "用户不存在");
    if (!verifyPassword(input.currentPassword, user.passwordHash)) {
      throw new AppError(400, "BAD_CURRENT_PASSWORD", "当前密码不正确");
    }
    await this.store.setUserPassword(userId, hashPassword(input.newPassword));
    await this.store.deleteUserSessions(userId);
    await this.event("auth.password.changed", { userId, account: user.username });
  }

  async resetPassword(input: ResetPasswordInput, ip?: string): Promise<void> {
    await this.hitLimit(`reset:ip:${ip ?? "unknown"}`, LIMITS.resetIp, "reset-ip", { account: input.email, ip });
    await this.verifyCode(input.email, "reset", input.code);
    const user = await this.store.findUserByEmail(input.email);
    if (!user) throw new AppError(400, "CODE_INVALID", "验证码不正确或已过期，请重新获取");
    await this.store.setUserPassword(user.id, hashPassword(input.newPassword));
    await this.store.deleteUserSessions(user.id);
    await this.event("auth.password.reset", { userId: user.id, account: user.username, ip: ip ?? null });
  }
}
