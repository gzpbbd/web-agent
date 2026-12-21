<script setup lang="ts">
import { computed } from "vue";
import { Folder, Menu } from "lucide-vue-next";
import { currentConversation, openSidebar, selectedWorkspace } from "../stores/chat";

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
        <span v-if="selectedWorkspace" class="workspace-chip" :title="selectedWorkspace.path">
          <Folder :size="12" :stroke-width="1.9" />
          {{ selectedWorkspace.name }}
        </span>
      </div>
    </div>
  </header>
</template>

<style scoped>
.chat-header {
  flex: 0 0 auto;
  padding: 19px 28px 6px;
  background: var(--paper);
}

.header-inner {
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: 900px;
  margin: 0 auto;
  min-height: 34px;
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
  align-items: center;
  gap: 10px;
  flex: 1;
  min-width: 0;
}

.title {
  color: var(--ink);
  font-family: var(--font-display);
  font-size: 17px;
  font-weight: 600;
  letter-spacing: -0.012em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: min(58vw, 560px);
}

.workspace-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  max-width: 240px;
  padding: 3px 8px 3px 7px;
  border-radius: 999px;
  background: rgba(27, 29, 27, 0.038);
  color: var(--muted);
  font-size: 11px;
  line-height: 1.5;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

@media (max-width: 900px) {
  .chat-header {
    padding: 12px 16px 4px;
  }

  .menu-button {
    display: grid;
  }

  .title {
    font-size: 15px;
    max-width: 46vw;
  }

  .workspace-chip {
    max-width: 34vw;
  }
}
</style>
