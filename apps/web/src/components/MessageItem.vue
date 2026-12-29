<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { Brain, Check, ChevronRight, Copy, GitFork, ListTree, LoaderCircle, Paperclip, RotateCcw } from "lucide-vue-next";
import type { MessageDto } from "@web-agent/contracts";
import BrandMark from "./BrandMark.vue";
import MarkdownContent from "./MarkdownContent.vue";
import ToolTraceList, { type AssistantStepView } from "./ToolTraceList.vue";
import { copyText } from "../lib/markdown";
import { formatFullTime, formatMessageTime } from "../lib/time";
import { forkCurrent, isBusy, openTrace, retryLastRun, state } from "../stores/chat";

const props = defineProps<{
  message: MessageDto;
  /** Ordered steps of an assistant turn: text → tools → text → tools … */
  steps?: AssistantStepView[];
  live?: boolean;
  modelLabel?: string;
  /** True for the newest turn in the transcript (offered 「重新生成」). */
  isLast?: boolean;
}>();

const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

const timeText = computed(() => formatMessageTime(props.message.createdAt));
const fullTime = computed(() => formatFullTime(props.message.createdAt));

/** 分叉点 = 这一轮回答的末尾（服务端会吸附到 user / 最终 assistant 消息边界）。 */
const canFork = computed(() => !props.live && props.message.ordinal > 0 && !isBusy.value);
const canRetry = computed(() => Boolean(props.isLast) && !props.live && !isBusy.value);

/**
 * The server appends uploaded file paths to the user message as a
 * "[附件]" block; split it off so the bubble shows text + chips.
 */
const userParts = computed(() => {
  const raw = props.message.content;
  const marker = "\n\n[附件]\n";
  const index = raw.indexOf(marker);
  if (index < 0) return { text: raw, attachments: [] as Array<{ name: string; path: string }> };
  const lines = raw
    .slice(index + marker.length)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "));
  const attachments = lines.map((line) => {
    const body = line.slice(2);
    const match = /^(.*?)（工作区路径：(.*?)）$/.exec(body);
    return match
      ? { name: match[1]!, path: match[2]! }
      : { name: body, path: "" };
  });
  return { text: raw.slice(0, index), attachments };
});

const isUserTextOnly = computed(() => props.message.role === "user" && userParts.value.attachments.length === 0);

const isAssistant = computed(() => props.message.role === "assistant");

const steps = computed<AssistantStepView[]>(() => props.steps ?? []);

const hasSteps = computed(() =>
  steps.value.some(
    (step) => step.text.trim().length > 0 || step.tools.length > 0 || Boolean(step.reasoning),
  ),
);

const showThinking = computed(
  () => Boolean(props.live) && !hasSteps.value,
);

/** While live: after tools finished and before the next step's text arrives. */
const waitingAfterTools = computed(() => {
  if (!props.live) return false;
  const last = steps.value[steps.value.length - 1];
  return Boolean(last && last.tools.length > 0 && last.tools.every((tool) => !tool.running));
});

const thinkingLabel = computed(() => {
  const last = steps.value[steps.value.length - 1];
  return last && last.tools.some((tool) => tool.running)
    ? "正在处理工具结果…"
    : "正在思考…";
});

/**
 * 「正在思考」已经持续了多久。thinking 模型（GLM / DeepSeek 等）常常先思考
 * 一两分钟才输出第一个字，只转圈会让人以为卡死了，这里把已等待的秒数亮出来。
 */
const waitingSeconds = ref(0);
let waitingTimer: ReturnType<typeof setInterval> | null = null;
const isWaiting = computed(() => Boolean(props.live) && (showThinking.value || waitingAfterTools.value));

function stopWaitingTimer(): void {
  if (waitingTimer) {
    clearInterval(waitingTimer);
    waitingTimer = null;
  }
}

watch(
  isWaiting,
  (waiting) => {
    stopWaitingTimer();
    waitingSeconds.value = 0;
    if (!waiting) return;
    waitingTimer = setInterval(() => {
      waitingSeconds.value += 1;
    }, 1000);
  },
  { immediate: true },
);

onBeforeUnmount(stopWaitingTimer);

/** Cursor only on the latest text block. */
const lastTextIndex = computed(() => {
  for (let index = steps.value.length - 1; index >= 0; index -= 1) {
    if (steps.value[index]!.text.trim().length > 0) return index;
  }
  return -1;
});

const modelText = computed(() => props.message.meta?.model ?? props.modelLabel ?? "");

const usageText = computed(() => {
  const usage = props.message.usage;
  if (!usage || usage.totalTokens <= 0) return "";
  return `${usage.totalTokens.toLocaleString("en-US")} tokens`;
});

async function copyMessage(): Promise<void> {
  const ok = await copyText(props.message.content);
  if (!ok) return;
  copied.value = true;
  if (copyTimer) clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    copied.value = false;
  }, 1600);
}

async function copyUserMessage(): Promise<void> {
  const ok = await copyText(userParts.value.text);
  if (!ok) return;
  copied.value = true;
  if (copyTimer) clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    copied.value = false;
  }, 1600);
}

function openRunTrace(runId: string | null | undefined): void {
  if (runId) void openTrace(runId);
}
</script>

<template>
  <article
    class="message"
    :class="[message.role, { live, interrupted: message.meta?.interrupted }]"
  >
    <template v-if="message.role === 'user'">
      <div class="user-row">
        <div class="user-cluster">
          <div v-if="userParts.attachments.length" class="user-attachments">
            <span
              v-for="(file, index) in userParts.attachments"
              :key="`${file.path}-${index}`"
              class="user-file"
              :title="file.path"
            >
              <Paperclip :size="11" />
              {{ file.name }}
            </span>
          </div>
          <div v-if="userParts.text" class="user-bubble">{{ userParts.text }}</div>
          <div class="user-actions">
            <span class="msg-time" :title="fullTime">{{ timeText }}</span>
            <button
              v-if="userParts.text"
              class="copy-button"
              type="button"
              :aria-label="copied ? '已复制消息' : '复制消息'"
              :title="copied ? '已复制' : '复制'"
              @click="copyUserMessage"
            >
              <Check v-if="copied" :size="12" />
              <Copy v-else :size="12" />
              <span>{{ copied ? "已复制" : "复制" }}</span>
            </button>
          </div>
        </div>
      </div>
    </template>

    <template v-else>
      <div class="assistant-row">
        <div class="assistant-avatar" :class="{ pulsing: live }" aria-hidden="true">
          <BrandMark :size="22" />
        </div>
        <div class="assistant-main">
          <template v-for="(step, index) in steps" :key="index">
            <details v-if="step.reasoning" class="reasoning-block">
              <summary class="reasoning-summary">
                <Brain :size="13" />
                <span>思考过程</span>
                <ChevronRight :size="12" class="reasoning-chevron" />
              </summary>
              <div class="reasoning-body">{{ step.reasoning }}</div>
            </details>
            <div v-if="step.text.trim()" class="assistant-content">
              <MarkdownContent :source="step.text" :streaming="Boolean(live) && index === lastTextIndex" />
            </div>
            <ToolTraceList v-if="step.tools.length" :tools="step.tools" />
          </template>

          <div v-if="showThinking || waitingAfterTools" class="thinking-row" role="status">
            <span class="thinking-dots" aria-hidden="true"><i></i><i></i><i></i></span>
            <span>{{ thinkingLabel }}</span>
            <span v-if="waitingSeconds >= 3" class="thinking-elapsed">{{ waitingSeconds }}s</span>
          </div>

          <div v-if="message.meta?.interrupted" class="interrupted-note">
            已停止 · 以上是已经生成的部分
          </div>
          <div v-else-if="message.meta?.stopReason === 'max_steps'" class="interrupted-note">
            已达到最大推理步数 · 以上是已经生成的部分
          </div>

          <footer v-if="!live" class="assistant-footer">
            <div class="footer-meta">
              <span class="msg-time" :title="fullTime">{{ timeText }}</span>
              <span v-if="modelText || usageText" class="meta-separator">·</span>
              <span v-if="modelText" class="meta-text">{{ modelText }}</span>
              <template v-if="modelText && usageText">
                <span class="meta-separator">·</span>
              </template>
              <span v-if="usageText" class="meta-text">{{ usageText }}</span>
              <span v-if="message.meta?.steps && message.meta.steps > 1" class="meta-text">
                · {{ message.meta.steps }} 步
              </span>
            </div>
            <div class="footer-actions">
              <button
                v-if="message.content"
                class="copy-button"
                type="button"
                :aria-label="copied ? '已复制回复' : '复制回复'"
                :title="copied ? '已复制' : '复制回复'"
                @click="copyMessage"
              >
                <Check v-if="copied" :size="13" />
                <Copy v-else :size="13" />
                <span>{{ copied ? "已复制" : "复制" }}</span>
              </button>
              <button
                v-if="canRetry"
                class="copy-button"
                type="button"
                aria-label="重新生成这条回答"
                title="重新生成（用当前模型重跑这一轮）"
                @click="retryLastRun()"
              >
                <RotateCcw :size="13" />
                <span>重新生成</span>
              </button>
              <button
                v-if="canFork"
                class="copy-button"
                type="button"
                aria-label="从这条回答分叉新会话"
                title="从这条回答分叉：复制到这里为止的对话到新会话，继续往下聊"
                @click="forkCurrent(message.ordinal)"
              >
                <LoaderCircle v-if="state.forking" :size="13" class="spin" />
                <GitFork v-else :size="13" />
                <span>分叉</span>
              </button>
              <button
                v-if="message.runId && !live"
                class="copy-button"
                type="button"
                aria-label="查看这次运行的执行轨迹"
                title="查看这次运行的执行轨迹"
                @click="openRunTrace(message.runId)"
              >
                <ListTree :size="13" />
              </button>
            </div>
          </footer>
        </div>
      </div>
    </template>
  </article>
</template>

<style scoped>
.message {
  padding-bottom: 22px;
}

.user-row {
  display: flex;
  justify-content: flex-end;
  padding-left: 12%;
}

.user-cluster {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  max-width: min(78%, 640px);
}

.user-attachments {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  margin-bottom: 6px;
}

.user-file {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
  color: var(--muted);
  font-size: 11.5px;
}

.user-bubble {
  max-width: 100%;
  padding: 9px 14px;
  border-radius: 16px 16px 4px 16px;
  background: var(--bubble);
  color: var(--bubble-ink);
  font-size: 14.5px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.user-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
  min-height: 18px;
  margin-top: -2px;
}

.assistant-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.assistant-avatar {
  flex: 0 0 24px;
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  margin-top: 1px;
  border-radius: 7px;
  background: var(--surface);
  box-shadow: 0 0 0 1px var(--line);
  transition: box-shadow 0.2s var(--ease);
}

.assistant-avatar.pulsing {
  box-shadow:
    0 0 0 1px #c5d3f5,
    0 0 0 4px rgba(37, 99, 235, 0.08);
}

.assistant-main {
  flex: 1;
  min-width: 0;
}

.assistant-content {
  color: var(--ink);
}

/* thinking 模型的思考原文：默认折叠，点一下展开（Codex / dsh 的「思考」块）。 */
.reasoning-block {
  margin: 0 0 6px;
}

.reasoning-summary {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 32px;
  padding: 4px 8px 4px 2px;
  color: var(--faint);
  font-size: 12px;
  line-height: 1.5;
  list-style: none;
  cursor: pointer;
  user-select: none;
}

.reasoning-summary::-webkit-details-marker {
  display: none;
}

.reasoning-summary:hover {
  color: var(--ink-soft);
}

.reasoning-chevron {
  flex: 0 0 auto;
  transition: transform 0.16s var(--ease);
}

.reasoning-block[open] .reasoning-chevron {
  transform: rotate(90deg);
}

.reasoning-block[open] .reasoning-summary {
  margin-bottom: 2px;
  color: var(--muted);
}

.reasoning-body {
  margin: 0 0 2px 5px;
  padding: 2px 0 2px 10px;
  border-left: 2px solid var(--line-strong);
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* 步骤之间：工具卡片之后的新一段文字留出间距，读起来是「说完 → 调工具 → 再说」。 */
.tools + .assistant-content {
  margin-top: 12px;
}

.thinking-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 26px;
  color: var(--muted);
  font-size: 12.5px;
}

.thinking-elapsed {
  color: var(--faint);
  font-variant-numeric: tabular-nums;
}

.thinking-dots {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 16px;
}

.thinking-dots i {
  display: block;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--faint);
  animation: thinking 1.25s ease-in-out infinite;
}

.thinking-dots i:nth-child(2) {
  animation-delay: 0.16s;
}

.thinking-dots i:nth-child(3) {
  animation-delay: 0.32s;
}

@keyframes thinking {
  0%,
  60%,
  100% {
    opacity: 0.35;
    transform: translateY(0);
  }
  30% {
    opacity: 1;
    transform: translateY(-2px);
  }
}

.interrupted-note {
  display: inline-flex;
  align-items: center;
  margin-top: 7px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #fdf3e3;
  color: var(--warn);
  font-size: 11px;
}

.assistant-footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px 6px;
  min-height: 22px;
  margin-top: 6px;
  color: var(--faint);
  font-size: 11px;
  line-height: 1.5;
}

.footer-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px 6px;
  min-width: 0;
  flex: 1 1 auto;
}

.footer-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
  margin-left: auto;
}

.msg-time {
  color: var(--faint);
  font-size: 11px;
  line-height: 1.5;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.meta-text {
  white-space: nowrap;
}

.meta-separator {
  color: #c9cbd0;
}

.copy-button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 7px;
  white-space: nowrap;
  margin-right: -4px;
  border-radius: 6px;
  color: var(--muted);
  font-size: 11px;
  opacity: 0;
  transition:
    opacity 0.14s var(--ease),
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.message:hover .copy-button,
.copy-button:focus-visible,
.copy-button:active {
  opacity: 1;
}

.copy-button:hover {
  background: rgba(20, 22, 24, 0.055);
  color: var(--ink-soft);
}

/* 用户消息的操作只在 hover 时出现，避免每条消息下方常驻一排按钮。 */
.user-actions .copy-button {
  opacity: 0;
  margin-right: 0;
  padding-top: 1px;
  padding-bottom: 1px;
}

.message:hover .user-actions .copy-button,
.user-actions .copy-button:focus-visible {
  opacity: 1;
}

@media (max-width: 620px) {
  .user-row {
    padding-left: 6%;
  }

  /* 触屏：思考过程的可点区域放大到 40px 高。 */
  .reasoning-summary {
    min-height: 40px;
    padding: 8px 10px 8px 2px;
  }

  .user-cluster {
    max-width: 90%;
  }

  .user-bubble {
    font-size: 14.5px;
  }

  .assistant-row {
    gap: 10px;
  }

  .copy-button {
    opacity: 1;
    min-height: 36px;
    padding: 6px 10px;
    font-size: 12px;
  }

  .user-actions .copy-button {
    opacity: 1;
    min-height: 32px;
    padding: 4px 10px;
  }

  /* 窄屏：元信息一行，操作按钮另起一行靠右，避免“复制”被挤成竖排。 */
  .footer-actions {
    flex: 1 1 100%;
    justify-content: flex-end;
  }
}
</style>
