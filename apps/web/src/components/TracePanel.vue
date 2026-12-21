<script setup lang="ts">
import { computed } from "vue";
import { Check, GitBranch, X } from "lucide-vue-next";
import type { MessageDto } from "@web-agent/contracts";
import { state } from "../stores/chat";

const messages = computed(() => state.messages);

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function excerpt(message: MessageDto): string {
  const plain = message.content
    .replace(/```[\s\S]*?```/g, "[代码块]")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "· ")
    .replace(/^>\s?/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const chars = Array.from(plain);
  return chars.length > 360 ? `${chars.slice(0, 360).join("")}…` : plain;
}

function modelLabelOf(message: MessageDto): string {
  const meta = message.meta;
  if (!meta) return "";
  if (meta.demoMode) return state.engineInfo?.label ?? "本地演示模型";
  return meta.model ?? state.engineInfo?.label ?? "模型";
}

function oneLine(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function roleLabel(message: MessageDto): string {
  if (message.role === "user") return "用户输入";
  return message.meta?.interrupted ? "回复中断" : "助手回复";
}
</script>

<template>
  <section class="panel">
    <div class="panel-scroll">
      <div class="panel-column">
        <header class="panel-head">
          <p class="eyebrow">TRACE / PERSISTED RUNS</p>
          <h2>这段对话是怎么发生的</h2>
          <p class="panel-lede">
            消息、模型回复、工具调用与 token 用量都来自 PostgreSQL 中已保存的记录。
          </p>
        </header>

        <div v-if="messages.length === 0" class="panel-empty">
          <span class="empty-icon"><GitBranch :size="18" /></span>
          <div>
            <h3>还没有可查看的轨迹</h3>
            <p>发送第一条消息后，这里会按时间顺序列出每一轮输入、回复和工具调用。</p>
          </div>
        </div>

        <div v-else class="timeline">
          <article
            v-for="(message, index) in messages"
            :key="message.id"
            class="trace-entry"
            :class="message.role"
          >
            <div class="trace-rail" aria-hidden="true">
              <span class="trace-dot"></span>
              <span v-if="index < messages.length - 1" class="trace-line"></span>
            </div>
            <div class="trace-body">
              <div class="trace-meta-row">
                <span class="trace-role">{{ roleLabel(message) }}</span>
                <span class="trace-time">{{ formatTime(message.createdAt) }}</span>
                <span v-if="message.runId" class="trace-run" :title="message.runId">
                  run {{ message.runId.slice(0, 8) }}
                </span>
              </div>

              <p class="trace-text">{{ excerpt(message) }}</p>

              <div v-if="message.role === 'assistant' && message.meta" class="trace-chips">
                <span v-if="modelLabelOf(message)" class="trace-chip">
                  模型 <code>{{ modelLabelOf(message) }}</code>
                </span>
                <span v-if="message.meta.steps" class="trace-chip">
                  ReAct {{ message.meta.steps }} 步
                </span>
                <span v-if="message.usage" class="trace-chip">
                  {{ message.usage.promptTokens.toLocaleString("en-US") }} in ·
                  {{ message.usage.completionTokens.toLocaleString("en-US") }} out
                </span>
                <span v-if="message.meta.interrupted" class="trace-chip warn">已中断</span>
              </div>

              <div v-if="message.meta?.tools?.length" class="trace-tool-list">
                <div
                  v-for="tool in message.meta.tools"
                  :key="tool.callId"
                  class="trace-tool"
                >
                  <span class="trace-tool-state" :class="{ failed: !tool.ok }">
                    <Check v-if="tool.ok" :size="11" :stroke-width="2.6" />
                    <X v-else :size="11" :stroke-width="2.6" />
                  </span>
                  <span class="trace-tool-name">{{ tool.name }}</span>
                  <span v-if="tool.durationMs !== undefined" class="trace-tool-duration">
                    {{ tool.durationMs }} ms
                  </span>
                  <span class="trace-tool-result" :title="tool.resultPreview">
                    {{ oneLine(tool.resultPreview) }}
                  </span>
                </div>
              </div>
            </div>
          </article>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.panel-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 28px 44px;
}

.panel-column {
  width: 100%;
  max-width: 900px;
  margin: 0 auto;
}

.panel-head {
  padding: 8px 0 0;
}

.eyebrow {
  margin: 0 0 12px;
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: 10.5px;
  letter-spacing: 0.12em;
}

.panel-head h2 {
  margin: 0;
  color: var(--ink);
  font-family: var(--font-display);
  font-size: clamp(24px, 2.6vw, 30px);
  font-weight: 640;
  letter-spacing: -0.03em;
  line-height: 1.25;
}

.panel-lede {
  max-width: 590px;
  margin: 10px 0 0;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.75;
}

.panel-empty {
  display: flex;
  align-items: flex-start;
  gap: 13px;
  margin-top: 30px;
  padding: 18px;
  border: 1px dashed var(--line-strong);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.45);
}

.empty-icon {
  flex: 0 0 36px;
  width: 36px;
  height: 36px;
  display: grid;
  place-items: center;
  border-radius: 10px;
  background: var(--accent-soft);
  color: var(--accent-ink);
}

.panel-empty h3 {
  margin: 1px 0 4px;
  font-size: 13.5px;
  font-weight: 600;
}

.panel-empty p {
  margin: 0;
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.7;
}

.timeline {
  margin-top: 28px;
}

.trace-entry {
  display: flex;
  gap: 13px;
  padding-bottom: 20px;
}

.trace-rail {
  position: relative;
  flex: 0 0 12px;
  display: flex;
  justify-content: center;
}

.trace-dot {
  position: relative;
  z-index: 1;
  width: 9px;
  height: 9px;
  margin-top: 16px;
  border-radius: 50%;
  background: #c4c7bd;
  box-shadow: 0 0 0 3px var(--paper);
}

.trace-entry.assistant .trace-dot {
  background: var(--accent);
  box-shadow: 0 0 0 3px var(--paper), 0 0 0 5px var(--accent-soft);
}

.trace-line {
  position: absolute;
  top: 28px;
  bottom: -28px;
  width: 1px;
  background: var(--line);
}

.trace-body {
  flex: 1;
  min-width: 0;
  padding: 11px 14px 12px;
  border: 1px solid var(--line);
  border-radius: 13px;
  background: rgba(255, 255, 255, 0.58);
}

.trace-entry.user .trace-body {
  border-color: rgba(49, 94, 231, 0.085);
  background: #f5f8ff;
}

.trace-meta-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 5px;
}

.trace-role {
  color: var(--ink-soft);
  font-size: 11.5px;
  font-weight: 600;
}

.trace-time,
.trace-run {
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: 10px;
  line-height: 1.5;
}

.trace-run {
  margin-left: auto;
  padding: 1px 6px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.6);
  white-space: nowrap;
}

.trace-text {
  display: -webkit-box;
  margin: 0;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 4;
  color: var(--ink);
  font-size: 13.5px;
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.trace-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 9px;
}

.trace-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--code-bg);
  color: var(--muted);
  font-size: 10.5px;
  line-height: 1.55;
}

.trace-chip code {
  color: var(--ink-soft);
  font-family: var(--font-mono);
  font-size: 10px;
}

.trace-chip.warn {
  border-color: #f0dfc6;
  background: #fcf1e2;
  color: var(--warn);
}

.trace-tool-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 10px;
}

.trace-tool {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid #e8e9e1;
  border-radius: 8px;
  background: var(--code-bg);
  color: var(--muted);
  font-size: 11px;
}

.trace-tool-state {
  flex: 0 0 17px;
  width: 17px;
  height: 17px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: #e0efe7;
  color: var(--ok);
}

.trace-tool-state.failed {
  background: #fbe8e4;
  color: var(--danger);
}

.trace-tool-name {
  flex: 0 0 auto;
  color: var(--ink-soft);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
}

.trace-tool-duration {
  flex: 0 0 auto;
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: 10px;
}

.trace-tool-result {
  min-width: 0;
  margin-left: auto;
  overflow: hidden;
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: 10px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

@media (max-width: 900px) {
  .panel-scroll {
    padding: 14px 16px 36px;
  }
}

@media (max-width: 560px) {
  .trace-tool-result {
    display: none;
  }

  .trace-run {
    display: none;
  }
}
</style>
