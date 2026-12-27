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
const LOGIN_FAIL_WINDOW_MS = 10 * 60_000;
const LOGIN_FAIL_LIMIT = 10;

interface LoginFailure {
  count: number;
  firstAt: number;
}

/**
 * 账号用例：注册（邮箱验证码）、登录（用户名或邮箱 + 密码）、退出、改密码、
 * 忘记密码（邮箱验证码重置）。验证码只存 sha256，会话 token 也只存 sha256。
 */
export class AuthService {
  private readonly loginFailures = new Map<string, LoginFailure>();

  constructor(
    private readonly store: AdminStore,
    private readonly mail: MailSender,
    private readonly options: { sessionDays: number },
  ) {}

  /* --------------------------- email codes -------------------------- */

  private async issueCode(email: string, purpose: "register" | "reset"): Promise<EmailCodeSentDto> {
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
    await this.mail.send({ to: email, subject, text });
    return {
      ok: true,
      expiresInSeconds: CODE_TTL_MS / 1000,
      ...(this.mail.real ? {} : { devCode: code }),
    };
  }

  /** 注册：给未注册的邮箱发验证码。 */
  async requestRegisterCode(email: string): Promise<EmailCodeSentDto> {
    const existing = await this.store.findUserByEmail(email);
    if (existing) throw new AppError(409, "EMAIL_TAKEN", "这个邮箱已经注册过了，可以直接登录");
    return this.issueCode(email, "register");
  }

  /** 忘记密码：给已注册的邮箱发重置验证码（邮箱不存在也返回成功，避免枚举账号）。 */
  async requestResetCode(email: string): Promise<EmailCodeSentDto> {
    const existing = await this.store.findUserByEmail(email);
    if (!existing) return { ok: true, expiresInSeconds: CODE_TTL_MS / 1000 };
    return this.issueCode(email, "reset");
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

  async register(input: RegisterRequest): Promise<SessionGrant> {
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
    return this.grantSession(created);
  }

  /* -------------------------------- login --------------------------- */

  private checkLoginThrottle(account: string): void {
    const key = account.toLowerCase();
    const failure = this.loginFailures.get(key);
    if (!failure) return;
    if (Date.now() - failure.firstAt > LOGIN_FAIL_WINDOW_MS) {
      this.loginFailures.delete(key);
      return;
    }
    if (failure.count >= LOGIN_FAIL_LIMIT) {
      throw new AppError(429, "LOGIN_TOO_MANY_ATTEMPTS", "登录失败次数过多，请 10 分钟后再试");
    }
  }

  private recordLoginFailure(account: string): void {
    const key = account.toLowerCase();
    const failure = this.loginFailures.get(key);
    if (!failure || Date.now() - failure.firstAt > LOGIN_FAIL_WINDOW_MS) {
      this.loginFailures.set(key, { count: 1, firstAt: Date.now() });
    } else {
      failure.count += 1;
    }
  }

  async login(input: LoginRequest): Promise<SessionGrant> {
    this.checkLoginThrottle(input.account);
    const user: UserAuthRecord | null = await this.store.findUserForLogin(input.account);
    if (!user || !verifyPassword(input.password, user.passwordHash)) {
      this.recordLoginFailure(input.account);
      throw new AppError(401, "BAD_CREDENTIALS", "用户名/邮箱或密码不正确");
    }
    this.loginFailures.delete(input.account.toLowerCase());
    return this.grantSession({
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      email: user.email,
      emailVerified: user.emailVerified,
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
  }

  async resetPassword(input: ResetPasswordInput): Promise<void> {
    await this.verifyCode(input.email, "reset", input.code);
    const user = await this.store.findUserByEmail(input.email);
    if (!user) throw new AppError(400, "CODE_INVALID", "验证码不正确或已过期，请重新获取");
    await this.store.setUserPassword(user.id, hashPassword(input.newPassword));
    await this.store.deleteUserSessions(user.id);
  }
}