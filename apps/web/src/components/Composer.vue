<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import {
  AlertCircle,
  ArrowUp,
  LoaderCircle,
  Square,
  X,
} from "lucide-vue-next";
import {
  cancelCurrentRun,
  dismissRunError,
  engineLabel,
  isBusy,
  sendMessage,
  state,
} from "../stores/chat";

const draft = ref("");
const focused = ref(false);
const stopping = ref(false);
const textarea = ref<HTMLTextAreaElement | null>(null);

const placeholder = computed(() => {
  if (!state.serviceReachable) return "管理端不可达，正在等待服务…";
  if (!state.engineOnline) return "Harness 引擎离线，暂时无法发送消息";
  return "给 web-agent 发送消息…";
});

const modelTitle = computed(() => {
  if (!state.engineInfo) return "等待 Harness 引擎提供模型信息";
  if (state.engineInfo.demoMode) {
    return "当前是无需密钥的本地演示模型。在 .env 中设置 MODEL_PROVIDER=openai 可切换真实模型。";
  }
  return `当前模型：${state.engineInfo.label} / ${state.engineInfo.model}`;
});

const footerSummary = computed(() => {
  const turns = state.messages.filter((message) => message.role === "user").length;
  if (turns === 0) return "";
  const tokens = state.messages.reduce(
    (sum, message) => sum + (message.usage?.totalTokens ?? 0),
    0,
  );
  return `${turns} 轮 · ${tokens.toLocaleString("en-US")} tokens`;
});

const canSend = computed(
  () => draft.value.trim().length > 0 && !isBusy.value && state.engineOnline,
);

function resize(): void {
  const element = textarea.value;
  if (!element) return;
  element.style.height = "auto";
  const next = Math.min(Math.max(element.scrollHeight, 26), 220);
  element.style.height = `${next}px`;
  element.style.overflowY = element.scrollHeight > 220 ? "auto" : "hidden";
}

function focusInput(): void {
  textarea.value?.focus();
}

async function submit(): Promise<void> {
  const text = draft.value.trim();
  if (!text || isBusy.value || !state.engineOnline) return;
  const ok = await sendMessage(text);
  if (ok && draft.value.trim() === text) {
    draft.value = "";
    await nextTick();
    resize();
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== "Enter" || event.shiftKey) return;
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void submit();
}

async function stop(): Promise<void> {
  if (stopping.value) return;
  stopping.value = true;
  await cancelCurrentRun();
}

watch(draft, () => {
  void nextTick(resize);
});

watch(
  () => state.currentId,
  () => {
    draft.value = "";
    stopping.value = false;
    void nextTick(() => {
      resize();
      if (state.currentId === null) focusInput();
    });
  },
);

watch(
  () => state.focusTick,
  () => {
    void nextTick(focusInput);
  },
);

watch(
  () => state.streaming,
  (value) => {
    if (!value) stopping.value = false;
  },
);

onMounted(() => {
  resize();
  if (!state.currentId) focusInput();
});

defineExpose({ focusInput });
</script>

<template>
  <div class="composer-zone">
    <div class="composer-wrap">
      <div v-if="state.reconnecting && state.streaming" class="reconnect-hint" role="status">
        <LoaderCircle :size="12" class="spin" />
        连接中断，正在重连并恢复本次回复…
      </div>

      <div v-if="state.runError" class="run-error" role="alert">
        <AlertCircle :size="15" class="run-error-icon" />
        <span class="run-error-text">{{ state.runError }}</span>
        <button
          class="run-error-close"
          type="button"
          aria-label="关闭错误提示"
          @click="dismissRunError"
        >
          <X :size="13" />
        </button>
      </div>

      <form
        class="composer"
        :class="{ focused, active: Boolean(state.streaming) }"
        @submit.prevent="submit"
      >
        <textarea
          ref="textarea"
          v-model="draft"
          rows="1"
          :placeholder="placeholder"
          :disabled="!state.engineOnline"
          aria-label="输入消息"
          autocapitalize="off"
          autocomplete="off"
          spellcheck="false"
          @input="resize"
          @focus="focused = true"
          @blur="focused = false"
          @keydown="onKeydown"
        ></textarea>

        <div class="composer-toolbar">
          <div class="model-chip" :title="modelTitle">
            <span
              class="model-dot"
              :class="{ demo: state.engineInfo?.demoMode, offline: !state.engineOnline }"
            ></span>
            <span class="model-label">{{ engineLabel }}</span>
            <span v-if="state.engineInfo?.model" class="model-name">
              {{ state.engineInfo.model }}
            </span>
          </div>

          <span class="toolbar-spacer"></span>

          <button
            v-if="state.streaming && state.streaming.runId"
            type="button"
            class="send-button stop"
            aria-label="停止生成"
            title="停止生成"
            @click="stop"
          >
            <LoaderCircle v-if="stopping" :size="16" class="spin" />
            <Square v-else :size="12" fill="currentColor" :stroke-width="1" />
          </button>
          <button
            v-else-if="state.streaming"
            type="button"
            class="send-button"
            aria-label="正在创建回复"
            disabled
          >
            <LoaderCircle :size="17" class="spin" />
          </button>
          <button
            v-else
            type="submit"
            class="send-button"
            :disabled="!canSend"
            aria-label="发送消息"
            title="发送"
          >
            <ArrowUp :size="18" :stroke-width="2.2" />
          </button>
        </div>
      </form>

      <div class="composer-foot">
        <span class="foot-hint">Enter 发送 · Shift + Enter 换行</span>
        <span v-if="footerSummary" class="foot-summary">{{ footerSummary }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.composer-zone {
  flex: 0 0 auto;
  padding: 0 28px 13px;
  background: linear-gradient(to bottom, rgba(253, 252, 250, 0), var(--paper) 26%);
}

.composer-wrap {
  width: 100%;
  max-width: 900px;
  margin: 0 auto;
}

.reconnect-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 8px 4px;
  color: var(--warn);
  font-size: 11.5px;
}

.run-error {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 10px;
  padding: 9px 10px 9px 11px;
  border: 1px solid #f0d6cf;
  border-radius: 11px;
  background: #fdf5f2;
  color: #8d3c31;
  font-size: 12.5px;
  line-height: 1.55;
}

.run-error-icon {
  flex: 0 0 auto;
  margin-top: 2px;
}

.run-error-text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.run-error-close {
  width: 22px;
  height: 22px;
  flex: 0 0 22px;
  display: grid;
  place-items: center;
  border-radius: 6px;
  color: #a76a60;
}

.run-error-close:hover {
  background: rgba(182, 64, 53, 0.08);
  color: var(--danger);
}

.composer {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 13px 11px 9px 17px;
  border: 1px solid var(--line-strong);
  border-radius: 18px;
  background: var(--surface);
  box-shadow:
    0 12px 32px rgba(27, 32, 24, 0.065),
    0 1px 2px rgba(27, 32, 24, 0.035);
  transition:
    border-color 0.16s var(--ease),
    box-shadow 0.16s var(--ease);
}

.composer.focused {
  border-color: #b8c4ea;
  box-shadow:
    0 14px 34px rgba(27, 32, 24, 0.075),
    0 0 0 4px rgba(49, 94, 231, 0.06);
}

.composer textarea {
  display: block;
  width: 100%;
  min-height: 26px;
  max-height: 220px;
  padding: 0 2px;
  border: 0;
  outline: 0;
  resize: none;
  background: transparent;
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.65;
}

.composer textarea::placeholder {
  color: #a3a69b;
}

.composer textarea:disabled {
  cursor: not-allowed;
}

.composer-toolbar {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 34px;
  padding-left: 1px;
}

.model-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 70%;
  padding: 4px 9px;
  border: 1px solid #ebebe3;
  border-radius: 999px;
  background: #f5f5f0;
  color: var(--ink-soft);
  font-size: 11.5px;
  line-height: 1.45;
}

.model-dot {
  width: 5px;
  height: 5px;
  flex: 0 0 5px;
  border-radius: 50%;
  background: var(--ok);
}

.model-dot.demo {
  background: var(--warn);
}

.model-dot.offline {
  background: var(--faint);
}

.model-label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.model-name {
  padding-left: 6px;
  border-left: 1px solid #dcddd5;
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: 10px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.toolbar-spacer {
  flex: 1;
}

.send-button {
  flex: 0 0 34px;
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--accent);
  color: #fff;
  transition:
    background 0.15s var(--ease),
    transform 0.15s var(--ease),
    color 0.15s var(--ease);
}

.send-button:hover:not(:disabled) {
  background: var(--accent-strong);
  transform: translateY(-1px);
}

.send-button:disabled {
  background: #dfe1da;
  color: #9da196;
  transform: none;
}

.send-button.stop {
  background: var(--ink);
  color: #fff;
}

.send-button.stop:hover {
  background: #000;
}

.composer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 22px;
  padding: 7px 6px 0;
  color: var(--faint);
  font-size: 10.5px;
  line-height: 1.5;
}

.foot-summary {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.01em;
  white-space: nowrap;
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 900px) {
  .composer-zone {
    padding: 0 16px 10px;
  }

  .composer {
    padding: 11px 10px 8px 14px;
    border-radius: 16px;
  }
}

@media (max-width: 520px) {
  .foot-hint {
    display: none;
  }

  .model-name {
    display: none;
  }

  .composer-foot {
    justify-content: flex-end;
  }
}
</style>
