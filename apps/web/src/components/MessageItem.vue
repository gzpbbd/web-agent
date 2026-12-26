<script setup lang="ts">
import { computed, ref } from "vue";
import { Check, Copy, GitFork, ListTree, LoaderCircle, Paperclip } from "lucide-vue-next";
import type { MessageDto } from "@web-agent/contracts";
import BrandMark from "./BrandMark.vue";
import MarkdownContent from "./MarkdownContent.vue";
import ToolTraceList, { type AssistantStepView } from "./ToolTraceList.vue";
import { copyText } from "../lib/markdown";
import { forkCurrent, isBusy, openTrace, state } from "../stores/chat";

const props = defineProps<{
  message: MessageDto;
  /** Ordered steps of an assistant turn: text → tools → text → tools … */
  steps?: AssistantStepView[];
  live?: boolean;
  modelLabel?: string;
}>();

const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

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
  steps.value.some((step) => step.text.trim().length > 0 || step.tools.length > 0),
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
            <button
              v-if="message.ordinal > 0 && !isBusy"
              class="copy-button"
              type="button"
              title="复制这条消息之前的对话到新会话，从这里继续"
              @click="forkCurrent(message.ordinal)"
            >
              <LoaderCircle v-if="state.forking" :size="12" class="spin" />
              <GitFork v-else :size="12" />
              <span>从此分叉</span>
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
            <div v-if="step.text.trim()" class="assistant-content">
              <MarkdownContent :source="step.text" :streaming="Boolean(live) && index === lastTextIndex" />
            </div>
            <ToolTraceList v-if="step.tools.length" :tools="step.tools" />
          </template>

          <div v-if="showThinking || waitingAfterTools" class="thinking-row" role="status">
            <span class="thinking-dots" aria-hidden="true"><i></i><i></i><i></i></span>
            <span>{{ thinkingLabel }}</span>
          </div>

          <div v-if="message.meta?.interrupted" class="interrupted-note">
            已停止 · 以上是已经生成的部分
          </div>
          <div v-else-if="message.meta?.stopReason === 'max_steps'" class="interrupted-note">
            已达到最大推理步数 · 以上是已经生成的部分
          </div>

          <footer v-if="!live && message.content" class="assistant-footer">
            <span v-if="modelText" class="meta-text">{{ modelText }}</span>
            <template v-if="modelText && usageText">
              <span class="meta-separator">·</span>
            </template>
            <span v-if="usageText" class="meta-text">{{ usageText }}</span>
            <span v-if="message.meta?.steps && message.meta.steps > 1" class="meta-text">
              · {{ message.meta.steps }} 步
            </span>
            <span class="footer-spacer"></span>
            <button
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
              v-if="message.runId && !live"
              class="copy-button"
              type="button"
              aria-label="查看这次运行的执行轨迹"
              title="查看这次运行的执行轨迹"
              @click="openRunTrace(message.runId)"
            >
              <ListTree :size="13" />
            </button>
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
  max-width: min(78%, 660px);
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
  border: 1px solid rgba(49, 94, 231, 0.12);
  border-radius: 999px;
  background: var(--surface);
  color: var(--bubble-ink);
  font-size: 11.5px;
}

.user-actions {
  display: flex;
  justify-content: flex-end;
  gap: 2px;
  min-height: 18px;
  margin-top: -2px;
}

.user-actions .copy-button {
  margin-right: 0;
  padding-top: 1px;
  padding-bottom: 1px;
}

.user-bubble {
  max-width: min(78%, 660px);
  padding: 9px 16px;
  border-radius: 17px 17px 5px 17px;
  border: 1px solid rgba(49, 94, 231, 0.065);
  background: var(--bubble);
  color: var(--bubble-ink);
  font-size: 14.5px;
  line-height: 1.68;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.assistant-row {
  display: flex;
  align-items: flex-start;
  gap: 13px;
}

.assistant-avatar {
  flex: 0 0 26px;
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  margin-top: 2px;
  border-radius: 8px;
  background: var(--surface);
  box-shadow: 0 0 0 1px var(--line);
  transition: box-shadow 0.2s var(--ease);
}

.assistant-avatar.pulsing {
  box-shadow:
    0 0 0 1px #c9d5fa,
    0 0 0 4px rgba(49, 94, 231, 0.06);
}

.assistant-main {
  flex: 1;
  min-width: 0;
}

.assistant-content {
  color: var(--ink);
}

/* 步骤之间：工具卡片之后的新一段文字留出间距，读起来是「说完 → 调工具 → 再说」。 */
.tools + .assistant-content {
  margin-top: 14px;
}

.thinking-row {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 30px;
  color: var(--muted);
  font-size: 12.5px;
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
  background: #fcf1e2;
  color: var(--warn);
  font-size: 11px;
}

.assistant-footer {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  margin-top: 6px;
  color: var(--faint);
  font-size: 11px;
  line-height: 1.5;
}

.meta-text {
  white-space: nowrap;
}

.meta-separator {
  color: #c0c2b9;
}

.footer-spacer {
  flex: 1;
}

.copy-button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 7px;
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
  background: rgba(27, 29, 27, 0.05);
  color: var(--ink-soft);
}

/* 用户消息的操作只在 hover 时出现，避免每条消息下方常驻一排按钮。 */
.user-actions .copy-button {
  opacity: 0;
}

.message:hover .user-actions .copy-button,
.user-actions .copy-button:focus-visible {
  opacity: 1;
}

@media (max-width: 620px) {
  .user-row {
    padding-left: 8%;
  }

  .user-bubble {
    max-width: 88%;
    font-size: 14.5px;
  }

  .assistant-row {
    gap: 10px;
  }

  .copy-button {
    opacity: 1;
  }

  .user-actions .copy-button {
    opacity: 1;
  }
}
</style>
