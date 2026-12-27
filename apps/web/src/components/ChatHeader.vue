<script setup lang="ts">
import { computed } from "vue";
import { Folder, GitFork, ListTree, LoaderCircle, Menu } from "lucide-vue-next";
import {
  currentConversation,
  forkCurrent,
  openSidebar,
  openTrace,
  selectedWorkspace,
  state,
} from "../stores/chat";

const title = computed(() => currentConversation.value?.title ?? "新会话");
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
          title="把当前对话复制为一个新会话（分叉）"
          aria-label="分叉会话"
          :disabled="Boolean(state.streaming) || state.forking || state.messages.length === 0"
          @click="forkCurrent()"
        >
          <LoaderCircle v-if="state.forking" :size="15" class="spin" />
          <GitFork v-else :size="16" />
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
    padding: 8px 14px 4px;
  }

  .menu-button {
    display: grid;
  }

  .title {
    font-size: 15px;
    max-width: 40vw;
  }

  .workspace-label {
    display: none;
  }
}
</style>