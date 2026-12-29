/**
 * API smoke for v6: auth (register code / login by username or email / change,
 * forgot & reset password / logout / me), per-account model CRUD, conversation
 * rename / delete / retry (retry uses a real model when BENCH_REAL=1).
 *
 * Run: pnpm tsx scripts/smoke-auth-models.ts   (admin on ADMIN_URL, default 4310)
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuthMeDto, EmailCodeSentDto, SendMessageResponse, ThreadMessagesDto } from "@web-agent/contracts";

const ADMIN_URL = (process.env.ADMIN_URL ?? "http://127.0.0.1:4310").replace(/\/+$/, "");
const SEED_PASSWORD = "webagent123";
let passed = 0;
function ok(name: string, detail = ""): void {
  passed += 1;
  console.log(`  PASS ${name}${detail ? ` — ${detail}` : ""}`);
}

class Client {
  cookie: string | null = null;
  async raw(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${ADMIN_URL}${route}`, {
      method,
      headers: {
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async json<T>(method: string, route: string, body?: unknown, expected = 200): Promise<T> {
    const res = await this.raw(method, route, body);
    const text = await res.text();
    const setCookie = res.headers.getSetCookie?.() ?? [];
    const session = setCookie.find((c) => c.startsWith("wa_session="));
    if (session) {
      if (session.startsWith("wa_session=;") || session.includes("Max-Age=0")) this.cookie = null;
      else this.cookie = session.split(";")[0]!;
    }
    assert.equal(res.status, expected, `${method} ${route} → ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }
}

async function main(): Promise<void> {
  const anon = new Client();
  // 1. /me 始终 200：未登录时 user 为 null（不把「没登录」当成 401 错误）
  const anonMe = await anon.json<{ user: unknown }>("GET", "/api/auth/me");
  assert.equal(anonMe.user, null);
  const boot = await anon.raw("GET", "/api/bootstrap");
  assert.equal(boot.status, 401);
  ok("无会话访问 /api/auth/me 返回 { user: null }，/api/bootstrap 仍是 401");

  // 2. login by username / email
  const alice = new Client();
  const usernameLogin = await alice.json<AuthMeDto>("POST", "/api/auth/login", { account: "alice", password: SEED_PASSWORD });
  assert.equal(usernameLogin.user.username, "alice");
  assert.equal(usernameLogin.user.email, "alice@web-agent.local");
  assert.ok(alice.cookie?.startsWith("wa_session="));
  const me = await alice.json<AuthMeDto>("GET", "/api/auth/me");
  assert.equal(me.user.id, "usr_alice");
  const byEmail = new Client();
  const emailLogin = await byEmail.json<AuthMeDto>("POST", "/api/auth/login", { account: "ALICE@web-agent.local", password: SEED_PASSWORD });
  assert.equal(emailLogin.user.id, "usr_alice");
  await anon.json("POST", "/api/auth/login", { account: "alice", password: "wrong-password" }, 401);
  ok("用户名 / 邮箱（大小写不敏感）+ 密码都能登录，错密码 401");

  // 3. register with email code (dev mode returns devCode)
  const stamp = Date.now().toString(36);
  const email = `u_${stamp}@example.com`;
  const username = `u_${stamp}`;
  const sent = await anon.json<EmailCodeSentDto>("POST", "/api/auth/register/code", { email });
  assert.match(sent.devCode ?? "", /^\d{6}$/);
  await anon.json("POST", "/api/auth/register/code", { email }, 429);
  await anon.json("POST", "/api/auth/register", { username, email, code: "000000", password: "passw0rd!" }, 400);
  const fresh = new Client();
  const registered = await fresh.json<AuthMeDto>("POST", "/api/auth/register", { username, email, code: sent.devCode, password: "passw0rd!" }, 201);
  assert.equal(registered.user.email, email);
  assert.equal(registered.user.emailVerified, true);
  await anon.json("POST", "/api/auth/register/code", { email }, 409);
  ok("注册：验证码（dev 回显）→ 校验 → 建号并自动登录；重复邮箱 409，错码 400");

  // 4. change password (invalidates sessions)
  await fresh.json("POST", "/api/auth/password/change", { currentPassword: "wrong-one", newPassword: "passw0rd!2" }, 400);
  await fresh.json("POST", "/api/auth/password/change", { currentPassword: "passw0rd!", newPassword: "passw0rd!2" });
  assert.equal((await fresh.json<{ user: unknown }>("GET", "/api/auth/me")).user, null);
  const afterChange = new Client();
  await afterChange.json("POST", "/api/auth/login", { account: email, password: "passw0rd!" }, 401);
  const changed = await afterChange.json<AuthMeDto>("POST", "/api/auth/login", { account: username, password: "passw0rd!2" });
  assert.equal(changed.user.username, username);
  ok("修改密码：验旧密码 → 成功后旧会话失效，新密码可登录");

  // 5. forgot password (reset code)
  const reset = await anon.json<EmailCodeSentDto>("POST", "/api/auth/password/code", { email });
  assert.match(reset.devCode ?? "", /^\d{6}$/);
  const unknown = await anon.json<EmailCodeSentDto>("POST", "/api/auth/password/code", { email: `nobody_${stamp}@example.com` });
  assert.equal(unknown.devCode, undefined);
  await anon.json("POST", "/api/auth/password/reset", { email, code: reset.devCode, newPassword: "n3wpassword!" });
  assert.equal((await afterChange.json<{ user: unknown }>("GET", "/api/auth/me")).user, null);
  const resetLogin = new Client();
  await resetLogin.json<AuthMeDto>("POST", "/api/auth/login", { account: email, password: "n3wpassword!" });
  ok("忘记密码：邮箱验证码 → 重置 → 旧会话失效、新密码可登录（未知邮箱不泄漏）");

  // 6. logout
  await resetLogin.json("POST", "/api/auth/logout");
  assert.equal((await resetLogin.json<{ user: unknown }>("GET", "/api/auth/me")).user, null);
  ok("退出登录后 cookie 清除、会话失效");

  // 7. per-account model CRUD
  const models = await alice.json<{ models: Array<{ id: string; name: string; apiKeyHint: string | null }> }>("GET", "/api/models");
  assert.ok(models.models.length >= 1);
  assert.ok(models.models.every((m) => m.apiKeyHint && !("apiKey" in m)), "api key must never be returned");
  const created = await alice.json<{ model: { id: string; name: string; apiKeyHint: string; contextWindow: number } }>(
    "POST", "/api/models",
    { name: "My GLM", baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4/", model: "glm-5.4", apiKey: "test-key-12345678", contextWindow: 200000 },
    201,
  );
  assert.equal(created.model.name, "My GLM");
  assert.match(created.model.apiKeyHint, /tes…5678/);
  assert.equal(created.model.contextWindow, 200000);
  const patched = await alice.json<{ model: { name: string; apiKeyHint: string } }>("PATCH", `/api/models/${created.model.id}`, { name: "My GLM 2", apiKey: "" });
  assert.equal(patched.model.name, "My GLM 2");
  assert.equal(patched.model.apiKeyHint, created.model.apiKeyHint);
  const rekeyed = await alice.json<{ model: { apiKeyHint: string } }>("PATCH", `/api/models/${created.model.id}`, { apiKey: "another-key-9999" });
  assert.match(rekeyed.model.apiKeyHint, /ano…9999/);
  // Bob cannot see / delete Alice's model
  const bob = new Client();
  await bob.json("POST", "/api/auth/login", { account: "bob", password: SEED_PASSWORD });
  const bobModels = await bob.json<{ models: Array<{ id: string }> }>("GET", "/api/models");
  assert.ok(!bobModels.models.some((m) => m.id === created.model.id));
  await bob.json("DELETE", `/api/models/${created.model.id}`, undefined, 404);
  await alice.json("DELETE", `/api/models/${created.model.id}`);
  await alice.json("PATCH", `/api/models/${created.model.id}`, { name: "x" }, 404);
  ok("模型配置：增/改（key 留空不改）/删；按账号隔离；明文 key 永不出服务端");

  // 8. conversation rename + delete (+ retry with real model when BENCH_REAL=1)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "webagent-v6-smoke-"));
  const { workspace } = await alice.json<{ workspace: { id: string } }>("POST", "/api/workspaces", { path: dir }, 201);
  const aliceModels = await alice.json<{ models: Array<{ id: string; model: string }> }>("GET", "/api/models");
  const model = aliceModels.models.find((m) => m.model.startsWith("deepseek")) ?? aliceModels.models[0]!;
  const { conversation } = await alice.json<{ conversation: { id: string; title: string } }>(
    "POST", "/api/conversations", { workspaceId: workspace.id, modelId: model.id }, 201,
  );
  const renamed = await alice.json<{ conversation: { title: string } }>("PATCH", `/api/conversations/${conversation.id}`, { title: "改名后的会话" });
  assert.equal(renamed.conversation.title, "改名后的会话");
  await bob.json("DELETE", `/api/conversations/${conversation.id}`, undefined, 404);
  ok("会话重命名 + 删除按账号隔离（Bob 删 Alice 的 404）");

  if (process.env.SMOKE_REAL === "1") {
    const started = await alice.json<SendMessageResponse>("POST", `/api/conversations/${conversation.id}/runs`, { content: "只回复两个字母：OK", modelId: model.id });
    const waitDone = async (): Promise<ThreadMessagesDto> => {
      for (let i = 0; i < 120; i += 1) {
        const data = await alice.json<ThreadMessagesDto>("GET", `/api/conversations/${conversation.id}/messages`);
        if (!data.activeRun) return data;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      throw new Error("run did not finish");
    };
    const first = await waitDone();
    const finals1 = first.messages.filter((m) => m.role === "assistant" && !m.toolCalls).length;
    assert.equal(finals1, 1);
    const retried = await alice.json<{ runId: string; status: string }>("POST", `/api/conversations/${conversation.id}/retry`, { modelId: model.id }, 202);
    assert.notEqual(retried.runId, started.runId);
    const second = await waitDone();
    const users = second.messages.filter((m) => m.role === "user").length;
    const finals2 = second.messages.filter((m) => m.role === "assistant" && !m.toolCalls).length;
    assert.equal(users, 1, "retry must not duplicate the user message");
    assert.equal(finals2, 1, "retry must replace the previous answer");
    ok("重新生成：删掉上一轮回答、保留用户消息、用新 run 重跑（真实模型）", `run=${retried.runId.slice(0, 8)}`);
  }

  await alice.json("DELETE", `/api/conversations/${conversation.id}`);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  console.log(`\n全部通过：${passed} 项（v6 账号 / 模型配置 / 会话管理）`);
}

main().catch((error) => {
  console.error("SMOKE FAILED:", error);
  process.exitCode = 1;
});
