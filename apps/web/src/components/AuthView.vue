<script setup lang="ts">
import { computed, ref } from "vue";
import { ArrowLeft, LoaderCircle } from "lucide-vue-next";
import BrandMark from "./BrandMark.vue";
import { api } from "../api/client";
import { bootstrap, signIn } from "../stores/chat";

type Mode = "login" | "register" | "forgot";
const mode = ref<Mode>("login");

const account = ref("");
const password = ref("");
const username = ref("");
const email = ref("");
const code = ref("");
const newPassword = ref("");
const confirmPassword = ref("");

const error = ref("");
const hint = ref("");
const devCode = ref("");
const busy = ref(false);
const cooldown = ref(0);
let cooldownTimer: ReturnType<typeof setInterval> | null = null;

const isDev = import.meta.env.DEV;
const title = computed(() =>
  mode.value === "login" ? "登录 web-agent" : mode.value === "register" ? "注册账号" : "重置密码",
);
const subtitle = computed(() =>
  mode.value === "login"
    ? "用用户名或邮箱 + 密码登录"
    : mode.value === "register"
      ? "用邮箱验证码注册（配了 SMTP 会发邮件，没配会直接显示验证码）"
      : "通过注册邮箱收验证码，设置新密码",
);

function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function switchMode(next: Mode): void {
  mode.value = next;
  error.value = "";
  hint.value = "";
  devCode.value = "";
}

function startCooldown(): void {
  cooldown.value = 60;
  if (cooldownTimer) clearInterval(cooldownTimer);
  cooldownTimer = setInterval(() => {
    cooldown.value -= 1;
    if (cooldown.value <= 0 && cooldownTimer) {
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
  }, 1000);
}

async function sendCode(kind: "register" | "reset"): Promise<void> {
  if (busy.value || cooldown.value > 0) return;
  const target = email.value.trim();
  if (!target) {
    error.value = "请先填写邮箱";
    return;
  }
  busy.value = true;
  error.value = "";
  try {
    const result = kind === "register" ? await api.requestRegisterCode(target) : await api.requestResetCode(target);
    devCode.value = result.devCode ?? "";
    if (result.devCode) code.value = result.devCode;
    hint.value = result.devCode
        ? "开发模式（未配置 SMTP）：验证码已直接显示在页面上，并写入服务端日志"
      : `验证码已发送到 ${target}，${Math.round(result.expiresInSeconds / 60)} 分钟内有效`;
    startCooldown();
  } catch (err) {
    error.value = messageOf(err);
  } finally {
    busy.value = false;
  }
}

async function submitLogin(): Promise<void> {
  if (busy.value) return;
  error.value = "";
  if (!account.value.trim() || !password.value) {
    error.value = "请输入用户名/邮箱和密码";
    return;
  }
  busy.value = true;
  try {
    const ok = await signIn(account.value, password.value);
    if (!ok) error.value = "登录失败，请检查账号和密码";
  } finally {
    busy.value = false;
  }
}

async function submitRegister(): Promise<void> {
  if (busy.value) return;
  error.value = "";
  if (!username.value.trim() || !email.value.trim() || !code.value.trim() || !password.value) {
    error.value = "请填写所有字段";
    return;
  }
  if (password.value.length < 8) {
    error.value = "密码至少 8 位";
    return;
  }
  if (confirmPassword.value && confirmPassword.value !== password.value) {
    error.value = "两次输入的密码不一致";
    return;
  }
  busy.value = true;
  try {
    await api.register({
      username: username.value.trim(),
      email: email.value.trim(),
      code: code.value.trim(),
      password: password.value,
    });
    await bootstrap();
  } catch (err) {
    error.value = messageOf(err);
  } finally {
    busy.value = false;
  }
}

async function submitForgot(): Promise<void> {
  if (busy.value) return;
  error.value = "";
  if (!email.value.trim() || !code.value.trim() || !newPassword.value) {
    error.value = "请填写邮箱、验证码和新密码";
    return;
  }
  if (newPassword.value.length < 8) {
    error.value = "新密码至少 8 位";
    return;
  }
  if (confirmPassword.value && confirmPassword.value !== newPassword.value) {
    error.value = "两次输入的密码不一致";
    return;
  }
  busy.value = true;
  try {
    await api.resetPassword({
      email: email.value.trim(),
      code: code.value.trim(),
      newPassword: newPassword.value,
    });
    account.value = email.value.trim();
    password.value = "";
    code.value = "";
    newPassword.value = "";
    confirmPassword.value = "";
    switchMode("login");
    hint.value = "密码已重置，请用新密码登录";
  } catch (err) {
    error.value = messageOf(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="auth-screen">
    <div class="auth-card">
      <div class="auth-brand">
        <BrandMark :size="30" />
        <span class="auth-brand-name">web-agent</span>
        <span class="auth-brand-tag">HARNESS</span>
      </div>

      <h1 class="auth-title">{{ title }}</h1>
      <p class="auth-sub">{{ subtitle }}</p>

      <form v-if="mode === 'login'" class="auth-form" @submit.prevent="submitLogin">
        <label class="auth-field">
          <span>用户名或邮箱</span>
          <input v-model="account" type="text" autocomplete="username" placeholder="alice 或 alice@web-agent.local" />
        </label>
        <label class="auth-field">
          <span>密码</span>
          <input v-model="password" type="password" autocomplete="current-password" placeholder="输入密码" />
        </label>
        <p v-if="error" class="auth-error" role="alert">{{ error }}</p>
        <p v-if="hint" class="auth-hint">{{ hint }}</p>
        <button class="auth-submit" type="submit" :disabled="busy">
          <LoaderCircle v-if="busy" :size="15" class="spin" />
          <span>登录</span>
        </button>
        <div class="auth-links">
          <button type="button" @click="switchMode('forgot')">忘记密码？</button>
          <span>
            还没有账号？
            <button type="button" @click="switchMode('register')">注册</button>
          </span>
        </div>
        <p v-if="isDev" class="auth-dev-note">
          本地种子账号：<code>alice</code> / <code>bob</code>，默认密码 <code>webagent123</code>
        </p>
      </form>

      <form v-else-if="mode === 'register'" class="auth-form" @submit.prevent="submitRegister">
        <label class="auth-field">
          <span>用户名</span>
          <input v-model="username" type="text" autocomplete="username" placeholder="3–24 位字母、数字或下划线" />
        </label>
        <label class="auth-field">
          <span>邮箱</span>
          <input v-model="email" type="email" autocomplete="email" placeholder="you@example.com" />
        </label>
        <label class="auth-field">
          <span>邮箱验证码</span>
          <div class="auth-code-row">
            <input v-model="code" type="text" inputmode="numeric" maxlength="6" placeholder="6 位数字" />
            <button type="button" class="auth-code-button" :disabled="busy || cooldown > 0" @click="sendCode('register')">
              {{ cooldown > 0 ? `${cooldown}s` : "发送验证码" }}
            </button>
          </div>
        </label>
        <p v-if="devCode" class="auth-devcord">开发模式验证码：<b>{{ devCode }}</b></p>
        <label class="auth-field">
          <span>密码</span>
          <input v-model="password" type="password" autocomplete="new-password" placeholder="至少 8 位" />
        </label>
        <label class="auth-field">
          <span>确认密码</span>
          <input v-model="confirmPassword" type="password" autocomplete="new-password" placeholder="再输入一次" />
        </label>
        <p v-if="error" class="auth-error" role="alert">{{ error }}</p>
        <p v-if="hint" class="auth-hint">{{ hint }}</p>
        <button class="auth-submit" type="submit" :disabled="busy">
          <LoaderCircle v-if="busy" :size="15" class="spin" />
          <span>注册并登录</span>
        </button>
        <div class="auth-links">
          <button type="button" @click="switchMode('login')"><ArrowLeft :size="13" /> 已有账号，去登录</button>
        </div>
      </form>

      <form v-else class="auth-form" @submit.prevent="submitForgot">
        <label class="auth-field">
          <span>注册邮箱</span>
          <input v-model="email" type="email" autocomplete="email" placeholder="you@example.com" />
        </label>
        <label class="auth-field">
          <span>验证码</span>
          <div class="auth-code-row">
            <input v-model="code" type="text" inputmode="numeric" maxlength="6" placeholder="6 位数字" />
            <button type="button" class="auth-code-button" :disabled="busy || cooldown > 0" @click="sendCode('reset')">
              {{ cooldown > 0 ? `${cooldown}s` : "发送验证码" }}
            </button>
          </div>
        </label>
        <p v-if="devCode" class="auth-devcord">开发模式验证码：<b>{{ devCode }}</b></p>
        <label class="auth-field">
          <span>新密码</span>
          <input v-model="newPassword" type="password" autocomplete="new-password" placeholder="至少 8 位" />
        </label>
        <label class="auth-field">
          <span>确认新密码</span>
          <input v-model="confirmPassword" type="password" autocomplete="new-password" placeholder="再输入一次" />
        </label>
        <p v-if="error" class="auth-error" role="alert">{{ error }}</p>
        <p v-if="hint" class="auth-hint">{{ hint }}</p>
        <button class="auth-submit" type="submit" :disabled="busy">
          <LoaderCircle v-if="busy" :size="15" class="spin" />
          <span>重置密码</span>
        </button>
        <div class="auth-links">
          <button type="button" @click="switchMode('login')"><ArrowLeft :size="13" /> 返回登录</button>
        </div>
      </form>
    </div>
  </div>
</template>

<style scoped>
.auth-screen {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  padding: 24px;
  background: var(--bg);
}

.auth-card {
  width: min(100%, 400px);
  padding: 28px 28px 22px;
  border: 1px solid var(--line);
  border-radius: 18px;
  background: var(--paper);
  box-shadow: 0 18px 50px rgba(15, 18, 22, 0.08);
}

.auth-brand {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 18px;
}

.auth-brand-name {
  font-family: var(--font-display);
  font-size: 17px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.auth-brand-tag {
  padding: 2px 5px;
  border-radius: 4px;
  background: #e9e9e5;
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 8.5px;
  font-weight: 600;
  letter-spacing: 0.1em;
}

.auth-title {
  font-family: var(--font-display);
  font-size: 22px;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--ink);
}

.auth-sub {
  margin: 4px 0 18px;
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.6;
}

.auth-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.auth-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.auth-field span {
  color: var(--ink-soft);
  font-size: 12px;
  font-weight: 600;
}

.auth-field input {
  height: 38px;
  padding: 0 11px;
  border: 1px solid var(--line-strong);
  border-radius: 10px;
  outline: 0;
  background: var(--surface);
  color: var(--ink);
  font-size: 13.5px;
  transition:
    border-color 0.14s var(--ease),
    box-shadow 0.14s var(--ease);
}

.auth-field input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
}

.auth-code-row {
  display: flex;
  gap: 8px;
}

.auth-code-row input {
  flex: 1;
  min-width: 0;
}

.auth-code-button {
  flex: 0 0 auto;
  height: 38px;
  padding: 0 12px;
  border: 1px solid var(--line-strong);
  border-radius: 10px;
  background: var(--surface);
  color: var(--ink-soft);
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
}

.auth-code-button:hover:not(:disabled) {
  background: #f5f5f3;
}

.auth-code-button:disabled {
  opacity: 0.55;
  cursor: default;
}

.auth-submit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 40px;
  margin-top: 4px;
  border-radius: 10px;
  background: var(--ink);
  color: #fff;
  font-size: 13.5px;
  font-weight: 600;
  transition: background 0.14s var(--ease);
}

.auth-submit:hover:not(:disabled) {
  background: #000;
}

.auth-submit:disabled {
  opacity: 0.6;
  cursor: default;
}

.auth-links {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 2px;
  color: var(--muted);
  font-size: 12px;
}

.auth-links button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--accent);
  font-size: 12px;
}

.auth-links button:hover {
  text-decoration: underline;
}

.auth-error {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: #fdf2f1;
  color: var(--danger);
  font-size: 12px;
  line-height: 1.5;
}

.auth-hint {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: #f1f7f3;
  color: var(--ok);
  font-size: 12px;
  line-height: 1.5;
}

.auth-devcord {
  margin: -4px 0 0;
  padding: 7px 10px;
  border-radius: 8px;
  background: #fdf8ee;
  color: var(--warn);
  font-size: 12px;
}

.auth-dev-note {
  margin: 4px 0 0;
  padding-top: 10px;
  border-top: 1px dashed var(--line);
  color: var(--faint);
  font-size: 11px;
  line-height: 1.6;
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
