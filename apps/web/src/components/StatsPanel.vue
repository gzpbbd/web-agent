<script setup lang="ts">
import { computed } from "vue";
import { BarChart3 } from "lucide-vue-next";
import { state } from "../stores/chat";

const stats = computed(() => {
  const messages = state.messages;
  const assistant = messages.filter((message) => message.role === "assistant");
  const tools = assistant.flatMap((message) => message.meta?.tools ?? []);
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  for (const message of assistant) {
    const usage = message.usage;
    if (!usage) continue;
    promptTokens += usage.promptTokens;
    completionTokens += usage.completionTokens;
    totalTokens += usage.totalTokens;
  }
  return {
    turns: messages.filter((message) => message.role === "user").length,
    replies: assistant.length,
    toolCalls: tools.length,
    toolSuccess: tools.filter((tool) => tool.ok).length,
    toolNames: [...new Set(tools.map((tool) => tool.name))],
    interrupted: assistant.filter((message) => message.meta?.interrupted).length,
    promptTokens,
    completionTokens,
    totalTokens,
  };
});

const promptPercent = computed(() =>
  stats.value.totalTokens > 0
    ? Math.round((stats.value.promptTokens / stats.value.totalTokens) * 100)
    : 0,
);

const hasMessages = computed(() => state.messages.length > 0);

function number(value: number): string {
  return value.toLocaleString("en-US");
}
</script>

<template>
  <section class="panel">
    <div class="panel-scroll">
      <div class="panel-column">
        <header class="panel-head">
          <p class="eyebrow">STATS / THIS CONVERSATION</p>
          <h2>这段对话的用量</h2>
          <p class="panel-lede">
            数字来自已保存的消息和每次运行的 usage 记录；本地演示模型的 token 数是估算值。
          </p>
        </header>

        <div v-if="!hasMessages" class="panel-empty">
          <span class="empty-icon"><BarChart3 :size="18" /></span>
          <div>
            <h3>还没有统计数据</h3>
            <p>发送第一条消息后，这里会显示轮次、工具调用次数和 token 构成。</p>
          </div>
        </div>

        <template v-else>
          <div class="stat-grid">
            <div class="stat-card">
              <span class="stat-label">对话轮次</span>
              <span class="stat-value">{{ stats.turns }}</span>
              <span class="stat-sub">你发出的消息</span>
            </div>
            <div class="stat-card">
              <span class="stat-label">助手回复</span>
              <span class="stat-value">{{ stats.replies }}</span>
              <span class="stat-sub">
                {{ stats.interrupted > 0 ? `${stats.interrupted} 条已中断` : "已写入 PostgreSQL" }}
              </span>
            </div>
            <div class="stat-card">
              <span class="stat-label">工具调用</span>
              <span class="stat-value">{{ stats.toolCalls }}</span>
              <span class="stat-sub">
                {{ stats.toolCalls > 0 ? `${stats.toolSuccess} 次成功` : "本轮没有调用" }}
              </span>
            </div>
            <div class="stat-card accent">
              <span class="stat-label">Token 用量</span>
              <span class="stat-value">{{ number(stats.totalTokens) }}</span>
              <span class="stat-sub">prompt + completion</span>
            </div>
          </div>

          <div class="detail-grid">
            <section class="panel-card">
              <h3>Token 构成</h3>
              <div
                class="token-bar"
                role="img"
                :aria-label="`提示 ${stats.promptTokens}，生成 ${stats.completionTokens}`"
              >
                <span class="token-prompt" :style="{ width: `${promptPercent}%` }"></span>
                <span class="token-completion" :style="{ width: `${100 - promptPercent}%` }"></span>
              </div>
              <div class="token-legend">
                <div class="legend-item">
                  <span class="legend-dot prompt"></span>
                  <span class="legend-name">Prompt</span>
                  <span class="legend-value">{{ number(stats.promptTokens) }}</span>
                  <span class="legend-percent">{{ promptPercent }}%</span>
                </div>
                <div class="legend-item">
                  <span class="legend-dot completion"></span>
                  <span class="legend-name">Completion</span>
                  <span class="legend-value">{{ number(stats.completionTokens) }}</span>
                  <span class="legend-percent">{{ 100 - promptPercent }}%</span>
                </div>
              </div>
              <p class="card-note">
                每一轮都会把系统提示、历史消息和工具结果一并送给模型，所以 prompt 用量会随对话增长。
              </p>
            </section>

            <section class="panel-card">
              <h3>运行环境</h3>
              <dl class="kv">
                <div class="kv-row">
                  <dt>模型</dt>
                  <dd>
                    {{ state.engineInfo?.label ?? "Harness 引擎" }}
                    <code v-if="state.engineInfo?.model">{{ state.engineInfo.model }}</code>
                  </dd>
                </div>
                <div class="kv-row">
                  <dt>Provider</dt>
                  <dd>
                    <code>{{ state.engineInfo?.provider ?? "—" }}</code>
                    <span v-if="state.engineInfo?.demoMode" class="tiny-tag">本地演示</span>
                  </dd>
                </div>
                <div class="kv-row">
                  <dt>工具</dt>
                  <dd>
                    <template v-if="stats.toolNames.length">
                      <code v-for="name in stats.toolNames" :key="name">{{ name }}</code>
                    </template>
                    <template v-else>
                      <span class="kv-muted">本轮没有调用工具</span>
                    </template>
                  </dd>
                </div>
                <div class="kv-row">
                  <dt>工作区</dt>
                  <dd>{{ state.workspaceName }}</dd>
                </div>
                <div class="kv-row">
                  <dt>存储</dt>
                  <dd><code>PostgreSQL</code> <span class="kv-muted">· engine_messages</span></dd>
                </div>
              </dl>
            </section>
          </div>
        </template>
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

.stat-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  margin-top: 28px;
}

.stat-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 14px 15px 13px;
  border: 1px solid var(--line);
  border-radius: 13px;
  background: rgba(255, 255, 255, 0.66);
}

.stat-card.accent {
  border-color: #d6dff7;
  background: #f4f7ff;
}

.stat-label {
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 500;
}

.stat-value {
  margin-top: 7px;
  color: var(--ink);
  font-family: var(--font-display);
  font-size: 30px;
  font-weight: 640;
  letter-spacing: -0.035em;
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
}

.stat-card.accent .stat-value {
  color: var(--accent-ink);
}

.stat-sub {
  margin-top: 5px;
  color: var(--faint);
  font-size: 10.5px;
  line-height: 1.45;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.detail-grid {
  display: grid;
  grid-template-columns: 1.08fr 0.92fr;
  gap: 12px;
  margin-top: 12px;
}

.panel-card {
  min-width: 0;
  padding: 16px 16px 15px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.54);
}

.panel-card h3 {
  margin: 0 0 13px;
  color: var(--ink);
  font-family: var(--font-display);
  font-size: 13.5px;
  font-weight: 650;
  letter-spacing: -0.01em;
}

.token-bar {
  display: flex;
  height: 9px;
  border-radius: 999px;
  background: var(--code-bg);
  overflow: hidden;
}

.token-prompt {
  background: #496fe0;
  min-width: 0;
  transition: width 0.35s var(--ease);
}

.token-completion {
  background: #b9c9f0;
  min-width: 0;
  transition: width 0.35s var(--ease);
}

.token-legend {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 15px;
}

.legend-item {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--muted);
  font-size: 12px;
}

.legend-dot {
  width: 7px;
  height: 7px;
  flex: 0 0 7px;
  border-radius: 2px;
}

.legend-dot.prompt {
  background: #496fe0;
}

.legend-dot.completion {
  background: #b9c9f0;
}

.legend-name {
  flex: 1;
}

.legend-value {
  color: var(--ink-soft);
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.legend-percent {
  flex: 0 0 34px;
  text-align: right;
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: 10px;
}

.card-note {
  margin: 14px 0 0;
  color: var(--faint);
  font-size: 11px;
  line-height: 1.7;
}

.kv {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
}

.kv-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  font-size: 12px;
  line-height: 1.6;
}

.kv dt {
  flex: 0 0 64px;
  color: var(--faint);
}

.kv dd {
  margin: 0;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  color: var(--ink-soft);
  overflow-wrap: anywhere;
}

.kv code {
  padding: 1px 5px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--code-bg);
  color: var(--ink-soft);
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 1.55;
}

.kv-muted {
  color: var(--faint);
}

.tiny-tag {
  padding: 1px 6px;
  border-radius: 999px;
  background: #fcf1e2;
  color: var(--warn);
  font-size: 10px;
}

@media (max-width: 900px) {
  .panel-scroll {
    padding: 14px 16px 36px;
  }
}

@media (max-width: 760px) {
  .stat-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .detail-grid {
    grid-template-columns: 1fr;
  }
}
</style>
