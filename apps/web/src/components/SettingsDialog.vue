<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { Check, Download, KeyRound, LoaderCircle, Pencil, Plus, Trash2, UserRound, X } from "lucide-vue-next";
import type { DiscoveredModelDto, ModelDto, ModelProviderPresetDto } from "@web-agent/contracts";
import { api } from "../api/client";
import { compactTokens, describeModelChoice, filterDiscoveredModels } from "../lib/models";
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

/* --- 添加模型：先选厂商（预设）→ 填 API Key → 拉取模型列表 → 点一个自动填好 --- */
const providers = ref<ModelProviderPresetDto[]>([]);
const provider = ref<ModelProviderPresetDto | null>(null);
const discovering = ref(false);
const discovered = ref<DiscoveredModelDto[]>([]);
const modelFilter = ref("");
const discoverNote = ref("");
const discoverError = ref("");
const filteredModels = computed(() => filterDiscoveredModels(discovered.value, modelFilter.value));
/** 拉取模型列表时的鉴权失败（Key 写错 / 没权限）——保存前要再确认一次。 */
const discoverAuthFailed = computed(() => /HTTP (401|403)/.test(discoverError.value));
/** v10：拉取到的模型可多选，一次把同厂商的一批模型都加进来。 */
const selectedIds = ref<string[]>([]);

/** 拉取模型列表失败后，保存模型前再确认一次：Key 错了模型能建出来，但对话一定失败。 */
function confirmDespiteDiscoverError(): boolean {
  if (!discoverError.value) return true;
  const hint = discoverAuthFailed.value ? "API Key 可能无效或无权限（" + discoverError.value + "）。" : "";
  return window.confirm(
    `${hint}\n\n仍然保存吗？保存后可以在模型列表里再改 API Key。`,
  );
}

// 改了 Key / Base URL 后，上一次拉取的结果和报错都作废（避免还弹旧的 401 提示）。
watch(
  () => [form.apiKey, form.baseUrl],
  () => {
    if (discoverError.value || discovered.value.length > 0) resetDiscovery();
  },
);

function toggleSelect(id: string): void {
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((item) => item !== id)
    : [...selectedIds.value, id];
}

function selectAllFiltered(): void {
  const merged = new Set([...selectedIds.value, ...filteredModels.value.map((model) => model.id)]);
  selectedIds.value = [...merged];
}

function clearSelection(): void {
  selectedIds.value = [];
}

/** 现有模型按厂商归组（厂商顺序按预设列表；没有对应预设的显示在最后）。 */
const modelGroups = computed(() => {
  const order = providers.value.map((preset) => preset.id);
  const groups = new Map<string, { id: string; name: string; baseUrl: string; models: ModelDto[] }>();
  for (const model of models.value) {
    const pid = model.provider || "custom";
    if (!groups.has(pid)) {
      const preset = providers.value.find((item) => item.id === pid);
      groups.set(pid, {
        id: pid,
        name: preset?.name ?? (pid === "custom" ? "自定义（OpenAI 兼容）" : pid),
        baseUrl: preset?.baseUrl ?? model.baseUrl,
        models: [],
      });
    }
    groups.get(pid)!.models.push(model);
  }
  return [...groups.values()].sort((a, b) => {
    const ai = order.indexOf(a.id);
    const bi = order.indexOf(b.id);
    return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
  });
});

async function loadProviders(): Promise<void> {
  if (providers.value.length > 0) return;
  try {
    providers.value = (await api.listModelProviders()).providers;
  } catch (error) {
    modelError.value = `读取厂商列表失败：${messageOf(error)}`;
  }
}

function resetDiscovery(): void {
  discovered.value = [];
  modelFilter.value = "";
  discoverNote.value = "";
  discoverError.value = "";
  selectedIds.value = [];
}

function startCreate(): void {
  editing.value = "new";
  provider.value = null;
  modelError.value = "";
  form.name = "";
  form.baseUrl = "";
  form.model = "";
  form.apiKey = "";
  form.contextWindow = 128000;
  resetDiscovery();
  void loadProviders();
}

function pickProvider(preset: ModelProviderPresetDto): void {
  provider.value = preset;
  modelError.value = "";
  resetDiscovery();
  form.baseUrl = preset.baseUrl;
  form.model = "";
  form.name = "";
  form.contextWindow = preset.defaultContextWindow;
}

/** 回到厂商选择步骤（顺带清掉上一个厂商的 key / 模型）。 */
function changeProvider(): void {
  provider.value = null;
  modelError.value = "";
  resetDiscovery();
  form.apiKey = "";
  form.model = "";
  form.name = "";
  form.baseUrl = "";
}

async function fetchModels(): Promise<void> {
  if (discovering.value) return;
  discoverError.value = "";
  discoverNote.value = "";
  if (!form.apiKey.trim()) {
    discoverError.value = "先填 API Key，再拉取模型列表";
    return;
  }
  if (!form.baseUrl.trim()) {
    discoverError.value = "先填 Base URL，再拉取模型列表";
    return;
  }
  discovering.value = true;
  try {
    const result = await api.discoverModels({
      ...(provider.value ? { providerId: provider.value.id } : {}),
      baseUrl: form.baseUrl.trim(),
      apiKey: form.apiKey.trim(),
    });
    discovered.value = result.models;
    modelFilter.value = "";
    discoverNote.value =
      result.source === "live"
        ? `已从厂商获取 ${result.models.length} 个模型，勾选要用的（可多选批量添加）`
        : result.models.length > 0
          ? `未能实时拉取，已列出预设模型（${result.models.length} 个）`
          : "";
    discoverError.value = result.error ?? "";
  } catch (error) {
    discoverError.value = messageOf(error);
  } finally {
    discovering.value = false;
  }
}

/** v10：把勾选的模型一次性加进来（每个模型用各自的上下文窗口）。 */
async function addSelectedModels(): Promise<void> {
  if (!provider.value || modelBusy.value || selectedIds.value.length === 0) return;
  if (!confirmDespiteDiscoverError()) return;
  modelError.value = "";
  modelBusy.value = true;
  let added = 0;
  const failures: string[] = [];
  try {
    for (const id of selectedIds.value) {
      const model = discovered.value.find((item) => item.id === id);
      if (!model) continue;
      const choice = describeModelChoice(model, provider.value);
      try {
        await api.createModel({
          providerId: provider.value.id,
          name: choice.name,
          baseUrl: form.baseUrl.trim(),
          model: model.id,
          apiKey: form.apiKey.trim(),
          contextWindow: choice.contextWindow,
        });
        added += 1;
      } catch (error) {
        failures.push(`${model.id}：${messageOf(error)}`);
      }
    }
    await refreshModels();
    if (added > 0) {
      notify(`已添加 ${added} 个模型`, "success");
      editing.value = null;
    }
    if (failures.length > 0) modelError.value = `部分模型添加失败：${failures.join("；")}`;
  } finally {
    modelBusy.value = false;
  }
}

function startEdit(model: ModelDto): void {
  editing.value = model;
  provider.value = null;
  modelError.value = "";
  resetDiscovery();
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
  if (creating && !confirmDespiteDiscoverError()) return;
  modelBusy.value = true;
  try {
    const payload = {
      name: form.name.trim(),
      baseUrl: form.baseUrl.trim(),
      model: form.model.trim(),
      contextWindow: Number(form.contextWindow) || 128000,
    };
    if (creating) {
      await api.createModel({
        ...payload,
        ...(provider.value ? { providerId: provider.value.id } : {}),
        apiKey: form.apiKey.trim(),
      });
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
    provider.value = null;
    modelError.value = "";
    resetDiscovery();
    void loadProviders();
    void refreshModels();
  },
);
</script>

<template>
  <Transition name="fade">
    <div v-if="state.settingsOpen" class="settings-backdrop" @click.self="closeSettings">
      <div
        v-focus-trap
        class="settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        @keydown.esc="closeSettings"
      >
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
                <p class="pane-desc">先选模型厂商、填 API Key，自动拉取模型列表；也可以自定义 OpenAI 兼容接口。</p>
              </div>
              <button class="btn ghost" type="button" @click="startCreate"><Plus :size="14" /> 添加模型</button>
            </div>

            <div v-if="editing === null" class="model-groups">
              <section v-for="group in modelGroups" :key="group.id" class="model-group">
                <header class="model-group-head">
                  <div class="model-group-title">
                    <span class="model-group-name">{{ group.name }}</span>
                    <span class="model-group-count">{{ group.models.length }} 个模型</span>
                  </div>
                  <span class="model-group-url" :title="group.baseUrl">{{ group.baseUrl }}</span>
                </header>
                <ul class="model-list">
                  <li v-for="model in group.models" :key="model.id" class="model-row">
                    <div class="model-main">
                      <span class="model-name">{{ model.name }}</span>
                      <span class="model-sub">
                        {{ model.model }} · {{ model.contextWindow.toLocaleString("en-US") }} ctx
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
                </ul>
              </section>
              <p v-if="models.length === 0" class="model-empty">还没有模型配置，点右上角「添加模型」。</p>
            </div>

            <form v-else class="model-form card" @submit.prevent="saveModel">
              <!-- 第 1 步：选厂商 -->
              <template v-if="editing === 'new' && !provider">
                <h4>添加模型 · 选择厂商</h4>
                <p class="pane-desc">
                  先选模型厂商，填 API Key 就能自动拉取模型列表；列表里没有合适的就选「自定义（OpenAI 兼容）」。
                </p>
                <div class="provider-grid">
                  <button
                    v-for="preset in providers"
                    :key="preset.id"
                    class="provider-card"
                    type="button"
                    @click="pickProvider(preset)"
                  >
                    <span class="provider-name">{{ preset.name }}</span>
                    <span class="provider-hint">{{ preset.hint || preset.baseUrl || "手动填写 Base URL 与模型 ID" }}</span>
                  </button>
                </div>
                <p v-if="providers.length === 0 && !modelError" class="discover-note">正在读取厂商列表…</p>
                <p v-if="modelError" class="pane-error" role="alert">{{ modelError }}</p>
                <div class="form-actions">
                  <button class="btn ghost" type="button" @click="cancelEdit">取消</button>
                </div>
              </template>

              <!-- 第 2 步：填 key → 拉列表（可多选批量添加）→ 或手填单条 -->
              <template v-else>
                <div class="model-form-head">
                  <h4>{{ editing === "new" ? `添加模型 · ${provider?.name ?? ""}` : `编辑模型 · ${(editing as ModelDto).name}` }}</h4>
                  <button v-if="editing === 'new'" class="link-button" type="button" @click="changeProvider">
                    ← 换一个厂商
                  </button>
                </div>

                <label class="field">
                  <span class="field-label">
                    API Key
                    <a
                      v-if="editing === 'new' && provider?.keyUrl"
                      class="key-link"
                      :href="provider.keyUrl"
                      target="_blank"
                      rel="noreferrer"
                    >去申请 ↗</a>
                  </span>
                  <input
                    v-model="form.apiKey"
                    type="password"
                    autocomplete="off"
                    :placeholder="editing === 'new' ? '粘贴 API Key（如 sk-…）' : `留空表示不修改（当前 ${(editing as ModelDto).apiKeyHint ?? '未设置'}）`"
                  />
                </label>

                <div v-if="editing === 'new'" class="discover-row">
                  <button
                    class="btn ghost"
                    type="button"
                    :disabled="discovering || !form.apiKey.trim()"
                    @click="fetchModels"
                  >
                    <LoaderCircle v-if="discovering" :size="13" class="spin" />
                    <Download v-else :size="14" />
                    拉取模型列表
                  </button>
                  <span v-if="discoverNote" class="discover-note">{{ discoverNote }}</span>
                </div>
                <p v-if="discoverError" class="pane-error" role="alert">{{ discoverError }}</p>

                <!-- 拉到了模型列表：勾选一批，一次添加（每个模型用各自的上下文窗口） -->
                <template v-if="editing === 'new' && discovered.length">
                  <input
                    v-if="discovered.length > 6"
                    v-model="modelFilter"
                    class="model-filter"
                    type="search"
                    placeholder="筛选模型（如 glm-4 / deepseek）…"
                    aria-label="筛选模型"
                  />
                  <div class="pick-toolbar">
                    <span class="discover-note">已选 {{ selectedIds.length }} / {{ discovered.length }}</span>
                    <span class="toolbar-spacer"></span>
                    <button class="link-button" type="button" @click="selectAllFiltered">全选</button>
                    <button v-if="selectedIds.length" class="link-button" type="button" @click="clearSelection">清空</button>
                  </div>
                  <div class="model-pick-list" role="group" aria-label="可用模型">
                    <button
                      v-for="model in filteredModels"
                      :key="model.id"
                      class="model-pick"
                      :class="{ picked: selectedIds.includes(model.id) }"
                      type="button"
                      role="checkbox"
                      :aria-checked="selectedIds.includes(model.id)"
                      @click="toggleSelect(model.id)"
                    >
                      <span class="model-pick-check" aria-hidden="true">
                        <Check v-if="selectedIds.includes(model.id)" :size="12" :stroke-width="3" />
                      </span>
                      <span class="model-pick-id">{{ model.id }}</span>
                      <span v-if="model.name" class="model-pick-name">{{ model.name }}</span>
                      <span v-if="model.contextWindow" class="model-pick-ctx">{{ compactTokens(model.contextWindow) }}</span>
                    </button>
                    <p v-if="filteredModels.length === 0" class="model-pick-empty">没有匹配「{{ modelFilter }}」的模型</p>
                  </div>

                  <p v-if="modelError" class="pane-error" role="alert">{{ modelError }}</p>
                  <div class="form-actions">
                    <button class="btn ghost" type="button" :disabled="modelBusy" @click="cancelEdit">取消</button>
                    <button
                      class="btn primary"
                      type="button"
                      :disabled="modelBusy || selectedIds.length === 0"
                      @click="addSelectedModels"
                    >
                      <LoaderCircle v-if="modelBusy" :size="13" class="spin" />
                      <span>{{ selectedIds.length ? `添加 ${selectedIds.length} 个模型` : "添加模型" }}</span>
                    </button>
                  </div>
                </template>

                <!-- 还没拉到列表（或拉取失败）：手动填一条 -->
                <template v-else>
                  <label class="field">
                    <span>模型 ID</span>
                    <input v-model="form.model" type="text" placeholder="例如 deepseek-chat / glm-5.4（或上面拉取模型列表）" />
                  </label>
                  <label class="field">
                    <span>显示名称</span>
                    <input v-model="form.name" type="text" placeholder="例如 DeepSeek-V4.1-Flash" />
                  </label>
                  <label class="field">
                    <span>Base URL（OpenAI 兼容）</span>
                    <input v-model="form.baseUrl" type="text" placeholder="https://api.deepseek.com" />
                  </label>
                  <label class="field">
                    <span>上下文窗口（tokens）</span>
                    <input v-model.number="form.contextWindow" type="number" min="1000" step="1" />
                  </label>

                  <p v-if="modelError" class="pane-error" role="alert">{{ modelError }}</p>
                  <div class="form-actions">
                    <button class="btn ghost" type="button" :disabled="modelBusy" @click="cancelEdit">取消</button>
                    <button class="btn primary" type="submit" :disabled="modelBusy">
                      <LoaderCircle v-if="modelBusy" :size="13" class="spin" />
                      <span>保存</span>
                    </button>
                  </div>
                </template>
              </template>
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

/* ---- 添加模型：厂商预设 + 模型列表 ---- */
.model-form-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.model-form-head h4 {
  margin: 0;
}

.link-button {
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
}

.link-button:hover {
  color: var(--ink);
}

.field-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.key-link {
  color: var(--accent);
  font-size: 11.5px;
  font-weight: 500;
  text-decoration: none;
}

.key-link:hover {
  text-decoration: underline;
}

.provider-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 8px;
}

.provider-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 11px;
  background: var(--surface);
  text-align: left;
  transition:
    border-color 0.14s var(--ease),
    background 0.14s var(--ease),
    box-shadow 0.14s var(--ease);
}

.provider-card:hover {
  border-color: #c3cfea;
  background: var(--accent-soft);
  box-shadow: 0 2px 8px rgba(37, 99, 235, 0.08);
}

.provider-name {
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
}

.provider-hint {
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.45;
}

.discover-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.discover-note {
  color: var(--muted);
  font-size: 12px;
}

.model-picks {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.model-filter {
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--surface);
  font-size: 13px;
}

.model-pick-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 208px;
  padding: 4px;
  overflow-y: auto;
  border: 1px solid var(--line);
  border-radius: 11px;
  background: #fafaf8;
}

.model-pick {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border-radius: 8px;
  text-align: left;
  font-size: 12.5px;
}

.model-pick:hover {
  background: rgba(20, 22, 24, 0.045);
}

.model-pick.picked {
  background: var(--accent-soft);
  box-shadow: inset 0 0 0 1px #b7c8f5;
}

.model-pick-id {
  color: var(--ink);
  font-family: var(--font-mono);
  font-size: 12px;
}

.model-pick-name {
  min-width: 0;
  overflow: hidden;
  color: var(--muted);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-pick-ctx {
  flex: 0 0 auto;
  margin-left: auto;
  color: var(--faint);
  font-size: 11px;
}

.model-pick-empty {
  margin: 6px;
  color: var(--muted);
  font-size: 12px;
}

.model-groups {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 12px;
}

.model-group {
  border: 1px solid var(--line);
  border-radius: 12px;
  background: #fbfbf9;
  overflow: hidden;
}

.model-group-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  background: #f4f4f1;
}

.model-group-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.model-group-name {
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
}

.model-group-count {
  color: var(--muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.model-group-url {
  min-width: 0;
  overflow: hidden;
  color: var(--faint);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-group .model-list {
  margin: 0;
  padding: 6px;
}

.pick-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
}

.model-pick-check {
  flex: 0 0 16px;
  display: inline-grid;
  place-items: center;
  width: 16px;
  height: 16px;
  border: 1.5px solid var(--line-strong);
  border-radius: 4px;
  color: #fff;
}

.model-pick.picked .model-pick-check {
  border-color: var(--accent);
  background: var(--accent);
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

  .provider-grid {
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }

  .provider-card {
    padding: 9px 10px;
  }

  .provider-hint {
    font-size: 11px;
  }

  .model-pick {
    padding: 9px;
  }

  .btn {
    height: 40px;
  }

  .icon-btn {
    flex-basis: 40px;
    width: 40px;
    height: 40px;
  }

  .model-key {
    display: none;
  }

  .settings-nav button {
    height: 40px;
  }
}
</style>
