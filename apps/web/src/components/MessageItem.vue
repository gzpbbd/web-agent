<script setup lang="ts">
import { computed, ref } from "vue";
import { Check, Copy } from "lucide-vue-next";
import type { MessageDto, ToolTrace } from "@web-agent/contracts";
import BrandMark from "./BrandMark.vue";
import MarkdownContent from "./MarkdownContent.vue";
import ToolTraceList, { type DisplayTool } from "./ToolTraceList.vue";
import { copyText } from "../lib/markdown";
import { deviceLabel } from "../stores/chat";

const props = defineProps<{
  message: MessageDto;
  live?: boolean;
  liveTools?: DisplayTool[];
  modelLabel?: string;
}>();

const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

const isAssistant = computed(() => props.message.role === "assistant");

const tools = computed<DisplayTool[]>(() => {
  if (props.live && props.liveTools) return props.liveTools;
  const traces: ToolTrace[] = props.message.meta?.tools ?? [];
  return traces.map((trace) => ({
    ...trace,
    running: false,
    deviceName: deviceLabel(trace.deviceId),
  }));
});

const showThinking = computed(
  () => Boolean(props.live) && !props.message.content && tools.value.length === 0,
);

const thinkingLabel = computed(() =>
  tools.value.length > 0 ? "正在处理工具结果…" : "正在思考…",
);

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
</script>

<template>
  <article
    class="message"
    :class="[message.role, { live, interrupted: message.meta?.interrupted }]"
  >
    <template v-if="message.role === 'user'">
      <div class="user-row">
        <div class="user-bubble">{{ message.content }}</div>
      </div>
    </template>

    <template v-else>
      <div class="assistant-row">
        <div class="assistant-avatar" :class="{ pulsing: live }" aria-hidden="true">
          <BrandMark :size="22" />
        </div>
        <div class="assistant-main">
          <ToolTraceList v-if="tools.length" :tools="tools" />

          <div v-if="message.content" class="assistant-content">
            <MarkdownContent :source="message.content" :streaming="live" />
          </div>
          <div v-else-if="showThinking" class="thinking-row" role="status">
            <span class="thinking-dots" aria-hidden="true"><i></i><i></i><i></i></span>
            <span>{{ thinkingLabel }}</span>
          </div>
          <div v-else-if="live && tools.length" class="thinking-row" role="status">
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
          </footer>
        </div>
      </div>
    </template>
  </article>
</template>

<style scoped>
.message {
  padding-bottom: 25px;
}

.user-row {
  display: flex;
  justify-content: flex-end;
  padding-left: 12%;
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
}
</style>
