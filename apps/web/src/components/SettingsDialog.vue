<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { KeyRound, LoaderCircle, Pencil, Plus, Trash2, UserRound, X } from "lucide-vue-next";
import type { ModelDto } from "@web-agent/contracts";
import { api } from "../api/client";
import { closeSettings, forceSignedOut, notify, refreshModels, state } from "../stores/chat";

const tab = computed<"account" | "models">({
  get: () => state.settingsTab,
  set: (value) => {
    state.settingsTab = value;
  },
});

/* ------------------------------ 账号 ------------------------------- */
const currentPassword = ref("");
const newPassword = ref("");
const confirmPassword = ref("");
const accountBusy = ref(false);
const accountError = ref("");

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function submitPassword(): Promise<void> {
  if (accountBusy.value) return;
  accountError.value = "";
  if (!currentPassword.value || !newPassword.value) {
    accountError.value = "请填写当前密码和新密码";
    return;
  }
  if (newPassword.value.length < 8) {
    accountError.value = "新密码至少 8 位";
    return;
  }
  if (confirmPassword.value && confirmPassword.value !== newPassword.value) {
    accountError.value = "两次输入的新密码不一致";
    return;
  }
  accountBusy.value = true;
  try {
    await api.changePassword({ currentPassword: currentPassword.value, newPassword: newPassword.value });
    notify("密码已修改，请用新密码重新登录", "success");
    forceSignedOut("密码已修改，请用新密码重新登录");
  } catch (error) {
    accountError.value = messageOf(error);
  } finally {
    accountBusy.value = false;
  }
}

/* ------------------------------ 模型 ------------------------------- */
const editing = ref<ModelDto | "new" | null>(null);
const form = reactive({
  name: "",
  baseUrl: "",
  model: "",
  apiKey: "",
  contextWindow: 128000,
});
const modelBusy = ref(false);
const modelError = ref("");

const models = computed<ModelDto[]>(() => state.models);

function startCreate(): void {
  editing.value = "new";
  modelError.value = "";
  form.name = "";
  form.baseUrl = "https://api.deepseek.com";
  form.model = "";
  form.apiKey = "";
  form.contextWindow = 128000;
}

function startEdit(model: ModelDto): void {
  editing.value = model;
  modelError.value = "";
  form.name = model.name;
  form.baseUrl = model.baseUrl;
  form.model = model.model;
  form.apiKey = "";
  form.contextWindow = model.contextWindow;
}

function cancelEdit(): void {
  editing.value = null;
  modelError.value = "";
}

async function saveModel(): Promise<void> {
  if (modelBusy.value) return;
  modelError.value = "";
  const creating = editing.value === "new";
  if (!form.name.trim() || !form.baseUrl.trim() || !form.model.trim()) {
    modelError.value = "名称、Base URL、模型 ID 不能为空";
    return;
  }
  if (creating && !form.apiKey.trim()) {
    modelError.value = "新建模型必须填写 API Key";
    return;
  }
  modelBusy.value = true;
  try {
    const payload = {
      name: form.name.trim(),
      baseUrl: form.baseUrl.trim(),
      model: form.model.trim(),
      contextWindow: Number(form.contextWindow) || 128000,
    };
    if (creating) {
      await api.createModel({ ...payload, apiKey: form.apiKey.trim() });
      notify("模型已添加", "success");
    } else if (editing.value && editing.value !== "new") {
      await api.updateModel(editing.value.id, {
        ...payload,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      });
      notify("模型已保存", "success");
    }
    await refreshModels();
    editing.value = null;
  } catch (error) {
    modelError.value = messageOf(error);
  } finally {
    modelBusy.value = false;
  }
}

async function removeModel(model: ModelDto): Promise<void> {
  if (!window.confirm(`确定删除模型「${model.name}」？（${model.model}）`)) return;
  try {
    await api.deleteModel(model.id);
    await refreshModels();
    notify("模型已删除", "success");
  } catch (error) {
    notify(messageOf(error), "error");
  }
}

watch(
  () => state.settingsOpen,
  (open) => {
    if (!open) return;
    accountError.value = "";
    currentPassword.value = "";
    newPassword.value = "";
    confirmPassword.value = "";
    editing.value = null;
    modelError.value = "";
    void refreshModels();
  },
);
</script>

<template>
  <Transition name="fade">
    <div v-if="state.settingsOpen" class="settings-backdrop" @click.self="closeSettings">
      <div class="settings-modal" role="dialog" aria-modal="true" aria-label="设置">
        <header class="settings-head">
          <h2>设置</h2>
          <button class="settings-close" type="button" aria-label="关闭设置" @click="closeSettings">
            <X :size="16" />
          </button>
        </header>
        <div class="settings-body">
          <nav class="settings-nav" aria-label="设置分类">
            <button type="button" :class="{ active: tab === 'account' }" @click="tab = 'account'">
              <UserRound :size="15" /> 账号
            </button>
            <button type="button" :class="{ active: tab === 'models' }" @click="tab = 'models'">
              <KeyRound :size="15" /> 模型
            </button>
          </nav>

          <section v-if="tab === 'account'" class="settings-pane">
            <h3>账号</h3>
            <p class="pane-desc">当前登录的账号与密码。</p>

            <div class="info-card">
              <div class="info-row">
                <span class="info-label">用户名</span>
                <span class="info-value">{{ state.user?.username }}</span>
              </div>
              <div class="info-row">
                <span class="info-label">显示名</span>
                <span class="info-value">{{ state.user?.displayName }}</span>
              </div>
              <div class="info-row">
                <span class="info-label">邮箱</span>
                <span class="info-value">
                  {{ state.user?.email ?? "未绑定" }}
                  <em v-if="state.user?.emailVerified" class="verified">已验证</em>
                </span>
              </div>
            </div>

            <h4>修改密码</h4>
            <form class="model-form" @submit.prevent="submitPassword">
              <label class="field">
                <span>当前密码</span>
                <input v-model="currentPassword" type="password" autocomplete="current-password" />
              </label>
              <label class="field">
                <span>新密码</span>
                <input v-model="newPassword" type="password" autocomplete="new-password" placeholder="至少 8 位" />
              </label>
              <label class="field">
                <span>确认新密码</span>
                <input v-model="confirmPassword" type="password" autocomplete="new-password" />
              </label>
              <p v-if="accountError" class="pane-error" role="alert">{{ accountError }}</p>
              <div class="form-actions">
                <button class="btn primary" type="submit" :disabled="accountBusy">
                  <LoaderCircle v-if="accountBusy" :size="13" class="spin" />
                  <span>修改密码</span>
                </button>
              </div>
            </form>
          </section>

          <section v-else class="settings-pane">
            <div class="pane-head">
              <div>
                <h3>模型</h3>
                <p class="pane-desc">每个账号自己的模型配置：填好 Base URL 与 API Key 即可用（OpenAI 兼容接口）。</p>
              </div>
              <button class="btn ghost" type="button" @click="startCreate"><Plus :size="14" /> 添加模型</button>
            </div>

            <ul class="model-list">
              <li v-for="model in models" :key="model.id" class="model-row">
                <div class="model-main">
                  <span class="model-name">{{ model.name }}</span>
                  <span class="model-sub">
                    {{ model.model }} · {{ model.baseUrl }} · {{ model.contextWindow.toLocaleString("en-US") }} ctx
                  </span>
                </div>
                <span class="model-key" :title="'API Key（打码显示）'">{{ model.apiKeyHint ?? "无 key" }}</span>
                <button class="icon-btn" type="button" :aria-label="`编辑模型 ${model.name}`" title="编辑" @click="startEdit(model)">
                  <Pencil :size="14" />
                </button>
                <button class="icon-btn danger" type="button" :aria-label="`删除模型 ${model.name}`" title="删除" @click="removeModel(model)">
                  <Trash2 :size="14" />
                </button>
              </li>
              <li v-if="models.length === 0" class="model-empty">还没有模型配置，点右上角「添加模型」。</li>
            </ul>

            <form v-if="editing !== null" class="model-form card" @submit.prevent="saveModel">
              <h4>{{ editing === "new" ? "添加模型" : `编辑模型 · ${(editing as ModelDto).name}` }}</h4>
              <label class="field">
                <span>名称</span>
                <input v-model="form.name" type="text" placeholder="例如 DeepSeek / GLM-5.4" />
              </label>
              <label class="field">
                <span>模型 ID</span>
                <input v-model="form.model" type="text" placeholder="例如 deepseek-chat / glm-5.4" />
              </label>
              <label class="field">
                <span>Base URL</span>
                <input v-model="form.baseUrl" type="text" placeholder="https://api.deepseek.com" />
              </label>
              <label class="field">
                <span>API Key</span>
                <input
                  v-model="form.apiKey"
                  type="password"
                  autocomplete="off"
                  :placeholder="editing === 'new' ? 'sk-…' : `留空表示不修改（当前 ${(editing as ModelDto).apiKeyHint ?? '未设置'}）`"
                />
              </label>
              <label class="field">
                <span>上下文窗口（tokens）</span>
                <input v-model.number="form.contextWindow" type="number" min="1000" step="1000" />
              </label>
              <p v-if="modelError" class="pane-error" role="alert">{{ modelError }}</p>
              <div class="form-actions">
                <button class="btn ghost" type="button" :disabled="modelBusy" @click="cancelEdit">取消</button>
                <button class="btn primary" type="submit" :disabled="modelBusy">
                  <LoaderCircle v-if="modelBusy" :size="13" class="spin" />
                  <span>保存</span>
                </button>
              </div>
            </form>
          </section>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.settings-backdrop {
  position: fixed;
  inset: 0;
  z-index: 88;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(16, 18, 22, 0.34);
  backdrop-filter: blur(4px);
}

.settings-modal {
  width: min(100%, 820px);
  height: min(100%, 600px);
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--paper);
  box-shadow: 0 24px 70px rgba(15, 18, 22, 0.25);
  overflow: hidden;
}

.settings-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 16px 12px 20px;
}

.settings-head h2 {
  font-family: var(--font-display);
  font-size: 17px;
  font-weight: 650;
  letter-spacing: -0.01em;
}

.settings-close {
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  color: var(--muted);
}

.settings-close:hover {
  background: rgba(20, 22, 24, 0.055);
  color: var(--ink);
}

.settings-body {
  flex: 1;
  min-height: 0;
  display: flex;
}

.settings-nav {
  flex: 0 0 168px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px 10px 14px;
  border-right: 1px solid var(--line);
}

.settings-nav button {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 10px;
  border-radius: 8px;
  color: var(--ink-soft);
  font-size: 13px;
  text-align: left;
}

.settings-nav button:hover {
  background: rgba(20, 22, 24, 0.045);
}

.settings-nav button.active {
  background: #e9eae6;
  color: var(--ink);
  font-weight: 600;
}

.settings-pane {
  flex: 1;
  min-width: 0;
  padding: 4px 22px 20px;
  overflow-y: auto;
}

.settings-pane h3 {
  font-family: var(--font-display);
  font-size: 16px;
  font-weight: 650;
}

.pane-desc {
  margin: 3px 0 14px;
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.6;
}

.pane-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.info-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: #fafaf8;
}

.info-row {
  display: flex;
  gap: 12px;
  font-size: 13px;
}

.info-label {
  flex: 0 0 60px;
  color: var(--faint);
}

.info-value {
  color: var(--ink);
  min-width: 0;
  overflow-wrap: anywhere;
}

.verified {
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  background: #e6f1ea;
  color: var(--ok);
  font-size: 10.5px;
  font-style: normal;
}

.settings-pane h4 {
  margin: 18px 0 8px;
  color: var(--ink-soft);
  font-size: 12.5px;
  font-weight: 600;
}

.model-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.model-form.card {
  margin-top: 14px;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: #fafaf8;
}

.model-form.card h4 {
  margin: 0;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field span {
  color: var(--ink-soft);
  font-size: 12px;
  font-weight: 600;
}

.field input {
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--line-strong);
  border-radius: 9px;
  outline: 0;
  background: var(--surface);
  color: var(--ink);
  font-size: 13px;
}

.field input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
}

.pane-error {
  margin: 0;
  padding: 7px 10px;
  border-radius: 8px;
  background: #fdf2f1;
  color: var(--danger);
  font-size: 12px;
}

.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 2px;
}

.btn {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 12px;
  border-radius: 9px;
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
}

.btn.primary {
  background: var(--ink);
  color: #fff;
}

.btn.primary:hover:not(:disabled) {
  background: #000;
}

.btn.ghost {
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--ink-soft);
}

.btn.ghost:hover:not(:disabled) {
  background: #f5f5f3;
}

.btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.model-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}

.model-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px 9px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
}

.model-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.model-name {
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
}

.model-sub {
  color: var(--faint);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-key {
  flex: 0 0 auto;
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 11px;
}

.icon-btn {
  flex: 0 0 28px;
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border-radius: 7px;
  color: var(--muted);
}

.icon-btn:hover {
  background: rgba(20, 22, 24, 0.06);
  color: var(--ink);
}

.icon-btn.danger:hover {
  background: #fbecea;
  color: var(--danger);
}

.model-empty {
  padding: 14px;
  border: 1px dashed var(--line-strong);
  border-radius: 10px;
  color: var(--faint);
  font-size: 12.5px;
  text-align: center;
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 700px) {
  /* 手机：底部卡片（bottom sheet），分类 tab 放到顶部横排。 */
  .settings-backdrop {
    padding: 0;
    place-items: end stretch;
  }

  .settings-modal {
    width: 100%;
    height: min(92dvh, 100%);
    border-radius: 18px 18px 0 0;
    border-bottom: 0;
  }

  .settings-head {
    padding: calc(14px + var(--safe-top, 0px)) 12px 10px 16px;
  }

  .settings-close {
    width: 40px;
    height: 40px;
  }

  .settings-body {
    flex-direction: column;
  }

  .settings-nav {
    flex: 0 0 auto;
    flex-direction: row;
    gap: 6px;
    padding: 0 14px 8px;
    border-right: 0;
    border-bottom: 1px solid var(--line);
    overflow-x: auto;
  }

  .settings-nav button {
    flex: 0 0 auto;
    height: 36px;
    padding: 0 14px;
  }

  .settings-pane {
    padding: 12px 16px calc(20px + var(--safe-bottom, 0px));
  }

  .btn {
    height: 36px;
  }

  .icon-btn {
    flex-basis: 36px;
    width: 36px;
    height: 36px;
  }

  .model-key {
    display: none;
  }
}
</style>
