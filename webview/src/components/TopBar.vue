<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import {
  Check,
  ChevronDown,
  GitBranch,
  MessageSquare,
  Plus,
  Search,
  Settings,
  Trash2,
} from 'lucide-vue-next';
import type { SessionSummary } from '@shared/types';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  sessions: SessionSummary[];
  activeSessionId: string;
  activeSessionTitle: string;
  isRunning: boolean;
}>();

const emit = defineEmits<{
  newSession: [];
  selectSession: [id: string];
  forkSession: [id: string];
  deleteSession: [id: string];
  openSettings: [];
}>();

const showSessions = ref(false);
const searchQuery = ref('');
const headerRef = ref<HTMLElement | null>(null);

const displayTitle = computed(() =>
  !props.activeSessionTitle || props.activeSessionTitle === 'New Chat'
    ? t('topbar.newChat')
    : props.activeSessionTitle,
);

const filteredSessions = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return props.sessions;
  return props.sessions.filter((s) => s.title.toLowerCase().includes(q));
});

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return t('time.justNow');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t('time.minutesAgo', { n: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t('time.hoursAgo', { n: diffHour });
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return t('time.yesterday');
  if (diffDay < 7) return t('time.daysAgo', { n: diffDay });
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function toggleSessions(): void {
  showSessions.value = !showSessions.value;
  if (!showSessions.value) {
    searchQuery.value = '';
  }
}

function onDocumentClick(e: MouseEvent): void {
  if (!showSessions.value) return;
  if (headerRef.value && !headerRef.value.contains(e.target as Node)) {
    showSessions.value = false;
    searchQuery.value = '';
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && showSessions.value) {
    showSessions.value = false;
    searchQuery.value = '';
  }
}

onMounted(() => {
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onKeydown);
});

onUnmounted(() => {
  document.removeEventListener('click', onDocumentClick);
  document.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <header
    ref="headerRef"
    class="relative flex items-center justify-between gap-2 px-2.5 h-9 border-b shrink-0 select-none"
    :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg)' }"
  >
    <!-- Left: Conversation Switcher (Claude Code "Past conversations" trigger) -->
    <button
      type="button"
      class="flex items-center gap-1.5 px-2 py-1 rounded-md vc-hover cursor-pointer text-xs min-w-0 max-w-[75%]"
      :title="t('topbar.switchSessionTitle')"
      @click.stop="toggleSessions"
    >
      <span class="truncate font-medium" :style="{ color: 'var(--vc-fg)' }">
        {{ displayTitle }}
      </span>
      <ChevronDown class="w-3.5 h-3.5 opacity-55 shrink-0" />
    </button>

    <!-- Right: Minimal Action Icons -->
    <div class="flex items-center gap-0.5 shrink-0">
      <button
        type="button"
        class="p-1.5 rounded-md vc-hover cursor-pointer disabled:opacity-40"
        :title="t('topbar.newSessionTitle')"
        :disabled="isRunning"
        @click="emit('newSession')"
      >
        <Plus class="w-4 h-4" />
      </button>
      <button
        type="button"
        class="p-1.5 rounded-md vc-hover cursor-pointer"
        :title="t('topbar.settingsTitle')"
        @click="emit('openSettings')"
      >
        <Settings class="w-3.5 h-3.5 opacity-85" />
      </button>
    </div>

    <!-- Past Conversations Popover -->
    <div
      v-if="showSessions"
      class="absolute left-2.5 top-10 z-30 w-72 max-w-[calc(100vw-20px)] rounded-lg border shadow-2xl overflow-hidden flex flex-col"
      :style="{ backgroundColor: 'var(--vc-bg-elevated)', borderColor: 'var(--vc-border)' }"
      @click.stop
    >
      <div
        class="px-2.5 py-1.5 border-b flex items-center justify-between text-[11px]"
        :style="{ borderColor: 'var(--vc-border-subtle)', color: 'var(--vc-fg-muted)' }"
      >
        <span class="font-medium">{{ t('topbar.pastConversations', { count: sessions.length }) }}</span>
        <button
          type="button"
          class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded vc-hover cursor-pointer text-[11px]"
          :style="{ color: 'var(--vc-fg)' }"
          :disabled="isRunning"
          @click="
            emit('newSession');
            showSessions = false;
          "
        >
          <Plus class="w-3 h-3" />
          <span>{{ t('common.new') }}</span>
        </button>
      </div>

      <!-- Optional Search Box when there are many sessions -->
      <div
        v-if="sessions.length > 4"
        class="flex items-center gap-1.5 px-2.5 py-1.5 border-b"
        :style="{ borderColor: 'var(--vc-border-subtle)' }"
      >
        <Search class="w-3.5 h-3.5 opacity-55 shrink-0" />
        <input
          v-model="searchQuery"
          type="text"
          class="flex-1 bg-transparent text-xs outline-none"
          :placeholder="t('topbar.searchSessions')"
        />
      </div>

      <div class="max-h-72 overflow-y-auto p-1 space-y-0.5">
        <div
          v-for="s in filteredSessions"
          :key="s.id"
          class="group flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-xs cursor-pointer vc-hover"
          :style="
            s.id === activeSessionId
              ? { backgroundColor: 'var(--vc-bg-selected)' }
              : {}
          "
          @click="
            emit('selectSession', s.id);
            showSessions = false;
          "
        >
          <MessageSquare class="w-3.5 h-3.5 shrink-0 opacity-50" />
          <div class="min-w-0 flex-1">
            <div class="truncate font-medium">
              {{ s.title === 'New Chat' ? t('topbar.newChat') : s.title }}
            </div>
            <div class="text-[10px] flex items-center gap-1.5" :style="{ color: 'var(--vc-fg-faint)' }">
              <span>{{ formatRelativeTime(s.updatedAt) }}</span>
              <span>·</span>
              <span>{{ t('topbar.messagesCount', { count: s.messageCount }) }}</span>
            </div>
          </div>

          <div class="flex items-center gap-0.5 shrink-0">
            <Check
              v-if="s.id === activeSessionId"
              class="w-3.5 h-3.5 group-hover:hidden"
              :style="{ color: 'var(--vc-brand)' }"
            />
            <button
              type="button"
              class="opacity-0 group-hover:opacity-80 hover:!opacity-100 p-1 rounded vc-hover cursor-pointer"
              :title="t('topbar.forkSession')"
              :disabled="isRunning"
              @click.stop="
                emit('forkSession', s.id);
                showSessions = false;
              "
            >
              <GitBranch class="w-3 h-3" />
            </button>
            <button
              v-if="sessions.length > 1"
              type="button"
              class="opacity-0 group-hover:opacity-80 hover:!opacity-100 p-1 rounded vc-hover cursor-pointer"
              :title="t('topbar.deleteSession')"
              @click.stop="emit('deleteSession', s.id)"
            >
              <Trash2 class="w-3 h-3" :style="{ color: 'var(--vc-danger)' }" />
            </button>
          </div>
        </div>

        <div
          v-if="filteredSessions.length === 0"
          class="py-4 text-center text-xs"
          :style="{ color: 'var(--vc-fg-muted)' }"
        >
          {{ t('topbar.noMatchingSessions') }}
        </div>
      </div>
    </div>
  </header>
</template>
