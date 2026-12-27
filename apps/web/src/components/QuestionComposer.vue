<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from "vue";
import { ArrowLeft, ArrowRight, Check, MessageCircleQuestion, Square } from "lucide-vue-next";
import type { UserQuestionItem } from "@web-agent/contracts";
import { answerQuestion, cancelCurrentRun, currentQuestion, skipQuestion, state } from "../stores/chat";
import { collectAnswers, emptyDrafts, hasAnswer, toggleOption, type QuestionDrafts } from "../lib/question";

/**
 * ask_user 的输入区提问卡（对齐 dsh 的 question composer / codex 的
 * request_user_input）：占住输入区而不是全屏遮罩，对话和上下文始终可见。
 * 一题一屏，多题可前后切换；选项带说明，下面永远可以自由输入“其他”。
 */
const drafts = reactive<QuestionDrafts>({});
const index = ref(0);
const busy = ref(false);
const card = ref<HTMLElement | null>(null);

const question = computed(() => currentQuestion.value);
const items = computed<UserQuestionItem[]>(() => question.value?.questions ?? []);
const current = computed<UserQuestionItem | null>(() => items.value[index.value] ?? null);
const currentDraft = computed(() => (current.value ? drafts[current.value.id] : undefined));
const isLast = computed(() => index.value >= items.value.length - 1);
const canSubmit = computed(() => hasAnswer(items.value, drafts));

watch(
  () => question.value?.id,
  async (id) => {
    for (const key of Object.keys(drafts)) delete drafts[key];
    if (!id) return;
    Object.assign(drafts, emptyDrafts(items.value));
    index.value = 0;
    busy.value = false;
    await nextTick();
    // Focus the card itself (not an option): keyboard users land in the right
    // place without an option looking selected before anything is picked.
    card.value?.focus();
  },
  { immediate: true },
);

function pick(label: string): void {
  if (!current.value || !currentDraft.value) return;
  toggleOption(current.value, currentDraft.value, label);
}

function picked(label: string): boolean {
  return Boolean(currentDraft.value?.selected.includes(label));
}

function advance(): void {
  if (!isLast.value) index.value += 1;
  else if (canSubmit.value) void submit();
}

async function submit(): Promise<void> {
  if (!question.value || busy.value || !canSubmit.value) return;
  busy.value = true;
  try {
    await answerQuestion(question.value.id, collectAnswers(items.value, drafts));
  } finally {
    busy.value = false;
  }
}

async function skip(): Promise<void> {
  if (!question.value || busy.value) return;
  busy.value = true;
  try {
    await skipQuestion(question.value.id);
  } finally {
    busy.value = false;
  }
}

function onCustomKeydown(event: KeyboardEvent): void {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  advance();
}
</script>

<template>
  <div v-if="question && current" class="question-zone">
    <div ref="card" class="question-card" role="group" aria-label="Agent 提问" tabindex="-1">
      <header class="q-head">
        <span class="q-eyebrow">
          <MessageCircleQuestion :size="13" />
          Agent 提问
        </span>
        <span v-if="items.length > 1" class="q-step">{{ index + 1 }} / {{ items.length }}</span>
        <span class="q-spacer"></span>
        <button
          v-if="state.streaming"
          class="q-stop"
          type="button"
          title="停止本次运行"
          @click="cancelCurrentRun()"
        >
          <Square :size="10" fill="currentColor" :stroke-width="1" />
          停止
        </button>
      </header>

      <section class="q-body">
        <p v-if="current.header" class="q-tag">{{ current.header }}</p>
        <h2 class="q-title">{{ current.question }}</h2>

        <div
          v-if="current.options && current.options.length"
          class="q-options"
          :role="current.multiSelect ? 'group' : 'radiogroup'"
          :aria-label="current.question"
        >
          <button
            v-for="option in current.options"
            :key="option.label"
            class="q-option"
            :class="{ picked: picked(option.label) }"
            type="button"
            :role="current.multiSelect ? 'checkbox' : 'radio'"
            :aria-checked="picked(option.label)"
            @click="pick(option.label)"
          >
            <span class="q-mark" aria-hidden="true">
              <Check v-if="picked(option.label)" :size="12" :stroke-width="3.2" />
            </span>
            <span class="q-option-text">
              <span class="q-option-label">{{ option.label }}</span>
              <span v-if="option.description" class="q-option-desc">{{ option.description }}</span>
            </span>
          </button>
        </div>

        <textarea
          v-if="currentDraft"
          v-model="currentDraft.custom"
          class="q-custom"
          rows="2"
          :placeholder="current.options && current.options.length ? '其他回答或补充说明（可选）…' : '输入你的回答…'"
          aria-label="你的回答"
          @keydown="onCustomKeydown"
        ></textarea>
      </section>

      <footer class="q-actions">
        <button class="q-btn ghost" type="button" :disabled="busy" title="不回答，Agent 会按合理假设继续" @click="skip">
          跳过提问
        </button>
        <button v-if="index > 0" class="q-btn ghost" type="button" :disabled="busy" @click="index -= 1">
          <ArrowLeft :size="13" />
          上一题
        </button>
        <span class="q-spacer"></span>
        <button v-if="!isLast" class="q-btn primary" type="button" :disabled="busy" @click="advance">
          下一题
          <ArrowRight :size="13" />
        </button>
        <button v-else class="q-btn primary" type="button" :disabled="busy || !canSubmit" @click="submit">
          提交回答
        </button>
      </footer>
      <p class="q-hint">Enter 提交 · Shift + Enter 换行 · 回答后 Agent 会继续执行</p>
    </div>
  </div>
</template>

<style scoped>
.question-zone {
  flex: 0 0 auto;
  padding: 0 24px 12px;
  background: linear-gradient(to bottom, rgba(255, 255, 255, 0), var(--paper) 24%);
}

.question-card {
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
  padding: 13px 16px 10px;
  border: 1px solid #c3cfea;
  border-radius: 16px;
  background: var(--surface);
  box-shadow:
    0 8px 28px rgba(15, 18, 22, 0.08),
    0 0 0 3px rgba(37, 99, 235, 0.06);
}

.question-card:focus {
  outline: none;
}

.q-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.q-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--accent-ink);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.q-step {
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: 11.5px;
  font-weight: 600;
}

.q-spacer {
  flex: 1;
}

.q-stop {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 8px;
  color: var(--muted);
  font-size: 12px;
}

.q-stop:hover {
  background: var(--bubble);
  color: var(--ink);
}

.q-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.q-tag {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  font-weight: 600;
}

.q-title {
  margin: 0;
  color: var(--ink);
  font-family: var(--font-display);
  font-size: 15.5px;
  font-weight: 600;
  line-height: 1.5;
}

.q-options {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 2px;
}

.q-option {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  text-align: left;
  transition:
    border-color 0.14s var(--ease),
    background 0.14s var(--ease);
}

.q-option:hover {
  border-color: var(--line-strong);
  background: #fafaf8;
}

.q-option.picked {
  border-color: #b7c8f5;
  background: var(--accent-soft);
}

.q-option:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.q-mark {
  flex: 0 0 auto;
  display: inline-grid;
  place-items: center;
  width: 16px;
  height: 16px;
  margin-top: 2px;
  border: 1.5px solid var(--line-strong);
  border-radius: 50%;
  color: #fff;
  transition:
    border-color 0.14s var(--ease),
    background 0.14s var(--ease);
}

.q-options[role="group"] .q-mark {
  border-radius: 4px;
}

.q-option.picked .q-mark {
  border-color: var(--accent);
  background: var(--accent);
}

.q-option-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.q-option-label {
  color: var(--ink);
  font-size: 13.5px;
  font-weight: 500;
}

.q-option-desc {
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.45;
}

.q-custom {
  width: 100%;
  min-height: 38px;
  max-height: 140px;
  resize: vertical;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  color: var(--ink);
  font-size: 13.5px;
  line-height: 1.5;
}

.q-custom:focus {
  outline: none;
  border-color: #c3cfea;
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.07);
}

.q-custom::placeholder {
  color: var(--faint);
}

.q-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
}

.q-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 12px;
  border-radius: 9px;
  font-size: 13px;
  font-weight: 500;
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease),
    opacity 0.14s var(--ease);
}

.q-btn.ghost {
  color: var(--muted);
}

.q-btn.ghost:hover:not(:disabled) {
  background: var(--bubble);
  color: var(--ink);
}

.q-btn.primary {
  padding: 6px 14px;
  background: var(--ink);
  color: #fff;
}

.q-btn.primary:hover:not(:disabled) {
  background: #000;
}

.q-btn:disabled {
  opacity: 0.42;
}

.q-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.q-hint {
  margin: 8px 2px 0;
  color: var(--faint);
  font-size: 11.5px;
}

@media (max-width: 720px) {
  .question-zone {
    padding: 0 12px calc(8px + var(--safe-bottom, 0px));
  }

  .question-card {
    padding: 12px 12px 8px;
  }

  .q-option {
    padding: 10px;
  }

  .q-custom {
    font-size: 16px;
  }

  .q-btn {
    padding: 8px 14px;
  }
}
</style>
