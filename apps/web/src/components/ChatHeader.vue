<script setup lang="ts">
import { computed } from "vue";
import { Download, Folder, ListTree, Menu } from "lucide-vue-next";
import { downloadText, transcriptMarkdown } from "../lib/export";
import {
  currentConversation,
  openSidebar,
  openTrace,
  selectedWorkspace,
  state,
} from "../stores/chat";

const title = computed(() => currentConversation.value?.title ?? "新会话");

function exportTranscript(): void {
  if (state.messages.length === 0) return;
  const safe = title.value.replace(/[\\/:*?"<>|]/g, "_").slice(0, 60) || "conversation";
  downloadText(`${safe}.md`, transcriptMarkdown(title.value, state.messages));
}
</script>

<template>
  <header class="chat-header">
    <div class="header-inner">
      <button class="menu-button" type="button" aria-label="打开侧栏" @click="openSidebar">
        <Menu :size="19" />
      </button>

      <div class="title-block">
        <h1 class="title" :title="title">{{ title }}</h1>
        <span v-if="selectedWorkspace" class="workspace-label" :title="selectedWorkspace.path">
          <Folder :size="12" :stroke-width="1.9" />
          {{ selectedWorkspace.name }}
        </span>
      </div>

      <div v-if="state.currentId" class="header-actions">
        <button
          class="icon-action"
          type="button"
          title="查看执行轨迹：每一步工具调用、LLM 请求体、子智能体"
          aria-label="查看执行轨迹"
          :disabled="Boolean(state.streaming)"
          @click="openTrace()"
        >
          <ListTree :size="16" />
        </button>
        <button
          class="icon-action"
          type="button"
          title="导出当前对话为 Markdown"
          aria-label="导出对话"
          :disabled="state.messages.length === 0"
          @click="exportTranscript"
        >
          <Download :size="16" />
        </button>
      </div>
    </div>
  </header>
</template>

<style scoped>
.chat-header {
  flex: 0 0 auto;
  padding: 10px 28px 6px;
  background: var(--paper);
}

.header-inner {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  max-width: 820px;
  margin: 0 auto;
  min-height: 36px;
}

.menu-button {
  display: none;
  width: 34px;
  height: 34px;
  place-items: center;
  border-radius: 9px;
  color: var(--ink-soft);
  flex: 0 0 auto;
}

.menu-button:hover {
  background: rgba(27, 29, 27, 0.055);
}

.title-block {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.title {
  color: var(--ink);
  font-family: var(--font-display);
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: min(46vw, 460px);
}

/* 工作区名作为标题旁的弱化文字，不再是 pill。 */
.workspace-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  color: var(--faint);
  font-size: 12px;
  white-space: nowrap;
}

.workspace-label svg {
  flex: 0 0 auto;
}

.header-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}

.icon-action {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  color: var(--muted);
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.icon-action:hover:not(:disabled) {
  background: rgba(27, 29, 27, 0.055);
  color: var(--ink);
}

.icon-action:disabled {
  opacity: 0.4;
  cursor: default;
}

.spin {
  animation: spin 0.9s linear infinite;
}

@media (max-width: 900px) {
  .chat-header {
    padding: 6px 8px 4px 6px;
    /* 独立 App（状态栏透明）时给刘海留出空间。 */
    padding-top: calc(6px + var(--safe-top, 0px));
    padding-left: calc(6px + var(--safe-left, 0px));
    padding-right: calc(8px + var(--safe-right, 0px));
  }

  .menu-button {
    display: grid;
    width: 40px;
    height: 40px;
  }

  .title-block {
    flex-direction: column;
    align-items: flex-start;
    gap: 0;
  }

  .title {
    font-size: 15px;
    max-width: 100%;
  }

  .workspace-label {
    display: none;
  }

  .icon-action {
    width: 40px;
    height: 40px;
  }
}
</style>
