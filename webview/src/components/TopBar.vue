<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  Archive,
  ArchiveRestore,
  Check,
  CheckSquare,
  ChevronDown,
  Download,
  FileCode2,
  FileJson,
  FolderOpen,
  GitBranch,
  Loader2,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Square,
  Trash2,
  X,
} from 'lucide-vue-next';
import type { SessionSearchResult, SessionSearchSnippet, SessionSummary } from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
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
  selectSession: [id: string, workspaceKey?: string];
  forkSession: [id: string, workspaceKey?: string];
  deleteSession: [id: string, workspaceKey?: string];
  deleteBatch: [items: Array<{ id: string; workspaceKey?: string }>];
  sessionsRefreshed: [sessions: SessionSummary[]];
  titleUpdated: [id: string, title: string];
  openSettings: [];
}>();

const showSessions = ref(false);
const searchQuery = ref('');
const scope = ref<'workspace' | 'all'>('workspace');
const showArchived = ref(false);
const selectMode = ref(false);
const selectedKeys = ref<Set<string>>(new Set());
const scopedSessions = ref<SessionSummary[]>([]);
const searchResults = ref<SessionSearchResult[] | null>(null);
const isSearching = ref(false);
const editingId = ref<string | null>(null);
const editingTitle = ref('');
const renameInputRef = ref<HTMLInputElement | null>(null);
const headerRef = ref<HTMLElement | null>(null);

let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchSeq = 0;

function itemKey(s: Pick<SessionSummary, 'id' | 'workspaceKey'>): string {
  return `${s.workspaceKey}:${s.id}`;
}

const displayTitle = computed(() =>
  !props.activeSessionTitle || props.activeSessionTitle === 'New Chat'
    ? t('topbar.newChat')
    : props.activeSessionTitle,
);

const effectiveSessions = computed<SessionSummary[]>(() => {
  if (scope.value === 'workspace' && !showArchived.value) {
    return props.sessions;
  }
  return scopedSessions.value;
});

interface SessionGroup {
  key: string;
  label: string;
  items: SessionSummary[];
}

const groupedSessions = computed<SessionGroup[]>(() => {
  const list = effectiveSessions.value;
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sevenDaysAgo = startOfToday - 6 * 24 * 60 * 60 * 1000;

  const pinned: SessionSummary[] = [];
  const today: SessionSummary[] = [];
  const week: SessionSummary[] = [];
  const earlier: SessionSummary[] = [];

  for (const s of list) {
    if (s.pinned && !s.archived) {
      pinned.push(s);
    } else if (s.updatedAt >= startOfToday) {
      today.push(s);
    } else if (s.updatedAt >= sevenDaysAgo) {
      week.push(s);
    } else {
      earlier.push(s);
    }
  }

  const groups: SessionGroup[] = [];
  if (pinned.length) groups.push({ key: 'pinned', label: t('topbar.groupPinned'), items: pinned });
  if (today.length) groups.push({ key: 'today', label: t('topbar.groupToday'), items: today });
  if (week.length) groups.push({ key: 'week', label: t('topbar.groupLast7Days'), items: week });
  if (earlier.length) groups.push({ key: 'earlier', label: t('topbar.groupEarlier'), items: earlier });
  return groups;
});

async function refreshScopedList(): Promise<void> {
  try {
    const res = await rpc('session:list', {
      scope: scope.value,
      includeArchived: showArchived.value,
    });
    scopedSessions.value = res.sessions;
    if (scope.value === 'workspace' && !showArchived.value) {
      emit('sessionsRefreshed', res.sessions);
    }
  } catch {
    // ignore transient list error
  }
}

async function runFullTextSearch(q: string): Promise<void> {
  const trimmed = q.trim();
  if (!trimmed) {
    searchResults.value = null;
    isSearching.value = false;
    return;
  }
  const seq = ++searchSeq;
  isSearching.value = true;
  try {
    const res = await rpc('session:search', {
      query: trimmed,
      scope: scope.value,
      includeArchived: showArchived.value,
      limit: 30,
    });
    if (seq === searchSeq) {
      searchResults.value = res.results;
    }
  } catch {
    if (seq === searchSeq) searchResults.value = [];
  } finally {
    if (seq === searchSeq) isSearching.value = false;
  }
}

watch(searchQuery, (q) => {
  if (searchTimer) clearTimeout(searchTimer);
  if (!q.trim()) {
    searchResults.value = null;
    isSearching.value = false;
    return;
  }
  searchTimer = setTimeout(() => void runFullTextSearch(q), 120);
});

watch([scope, showArchived], () => {
  if (!showSessions.value) return;
  void refreshScopedList();
  if (searchQuery.value.trim()) {
    void runFullTextSearch(searchQuery.value);
  }
});

function splitSnippet(snippet: SessionSearchSnippet): Array<{ text: string; hit: boolean }> {
  const out: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of snippet.highlights) {
    if (start > cursor) out.push({ text: snippet.text.slice(cursor, start), hit: false });
    if (end > start) out.push({ text: snippet.text.slice(start, end), hit: true });
    cursor = Math.max(cursor, end);
  }
  if (cursor < snippet.text.length) {
    out.push({ text: snippet.text.slice(cursor), hit: false });
  }
  return out;
}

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

function closePopover(): void {
  showSessions.value = false;
  searchQuery.value = '';
  searchResults.value = null;
  selectMode.value = false;
  selectedKeys.value = new Set();
  editingId.value = null;
}

function toggleSessions(): void {
  if (showSessions.value) {
    closePopover();
  } else {
    showSessions.value = true;
    void refreshScopedList();
  }
}

async function startRename(s: SessionSummary): Promise<void> {
  editingId.value = itemKey(s);
  editingTitle.value = s.title === 'New Chat' ? '' : s.title;
  await nextTick();
  renameInputRef.value?.focus();
  renameInputRef.value?.select();
}

async function commitRename(s: SessionSummary): Promise<void> {
  const next = editingTitle.value.trim();
  editingId.value = null;
  if (!next || next === s.title) return;
  try {
    const res = await rpc('session:rename', {
      id: s.id,
      title: next,
      workspaceKey: s.workspaceKey,
    });
    emit('sessionsRefreshed', res.sessions);
    emit('titleUpdated', s.id, next);
    await refreshScopedList();
    if (searchQuery.value.trim()) await runFullTextSearch(searchQuery.value);
  } catch {
    // ignore
  }
}

async function togglePin(s: SessionSummary): Promise<void> {
  try {
    const res = await rpc('session:pin', {
      id: s.id,
      pinned: !s.pinned,
      workspaceKey: s.workspaceKey,
    });
    emit('sessionsRefreshed', res.sessions);
    await refreshScopedList();
    if (searchQuery.value.trim()) await runFullTextSearch(searchQuery.value);
  } catch {
    // ignore
  }
}

async function toggleArchive(s: SessionSummary): Promise<void> {
  try {
    const res = await rpc('session:archive', {
      id: s.id,
      archived: !s.archived,
      workspaceKey: s.workspaceKey,
    });
    emit('sessionsRefreshed', res.sessions);
    await refreshScopedList();
    if (searchQuery.value.trim()) await runFullTextSearch(searchQuery.value);
  } catch {
    // ignore
  }
}

async function exportSession(s: SessionSummary, format: 'markdown' | 'json'): Promise<void> {
  try {
    await rpc('session:export', { id: s.id, format, workspaceKey: s.workspaceKey });
  } catch {
    // ignore
  }
}

function toggleSelection(s: SessionSummary): void {
  const key = itemKey(s);
  const next = new Set(selectedKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  selectedKeys.value = next;
}

function confirmBatchDelete(): void {
  if (selectedKeys.value.size === 0) return;
  const items: Array<{ id: string; workspaceKey?: string }> = [];
  for (const key of selectedKeys.value) {
    const sep = key.indexOf(':');
    if (sep > 0) {
      items.push({ workspaceKey: key.slice(0, sep), id: key.slice(sep + 1) });
    }
  }
  emit('deleteBatch', items);
  selectedKeys.value = new Set();
  selectMode.value = false;
  setTimeout(() => void refreshScopedList(), 100);
}

function handleRowClick(s: SessionSummary): void {
  if (editingId.value === itemKey(s)) return;
  if (selectMode.value) {
    toggleSelection(s);
    return;
  }
  emit('selectSession', s.id, s.workspaceKey);
  closePopover();
}

function onDocumentClick(e: MouseEvent): void {
  if (!showSessions.value) return;
  if (headerRef.value && !headerRef.value.contains(e.target as Node)) {
    closePopover();
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && showSessions.value) {
    if (editingId.value) {
      editingId.value = null;
    } else {
      closePopover();
    }
  }
}

onMounted(() => {
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onKeydown);
});

onUnmounted(() => {
  if (searchTimer) clearTimeout(searchTimer);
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
    <!-- Left: Conversation Switcher -->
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

    <!-- Past Conversations Popover (REQ-14) -->
    <div
      v-if="showSessions"
      class="absolute left-2 top-10 z-30 w-[340px] max-w-[calc(100vw-16px)] rounded-lg border shadow-2xl overflow-hidden flex flex-col"
      :style="{ backgroundColor: 'var(--vc-bg-elevated)', borderColor: 'var(--vc-border)' }"
      @click.stop
    >
      <!-- Top Header -->
      <div
        class="px-2.5 py-1.5 border-b flex items-center justify-between gap-2 text-[11px]"
        :style="{ borderColor: 'var(--vc-border-subtle)', color: 'var(--vc-fg-muted)' }"
      >
        <span class="font-medium truncate">
          {{
            searchResults !== null
              ? t('topbar.searchMatches', { count: searchResults.length })
              : t('topbar.pastConversations', { count: effectiveSessions.length })
          }}
        </span>
        <div class="flex items-center gap-1 shrink-0">
          <button
            v-if="!selectMode"
            type="button"
            class="px-1.5 py-0.5 rounded vc-hover cursor-pointer text-[10.5px]"
            :style="{ color: 'var(--vc-fg-muted)' }"
            @click="selectMode = true"
          >
            {{ t('topbar.selectMode') }}
          </button>
          <template v-else>
            <button
              type="button"
              class="px-1.5 py-0.5 rounded cursor-pointer text-[10.5px] font-medium disabled:opacity-40"
              :style="{
                backgroundColor: 'var(--vc-danger-soft)',
                color: 'var(--vc-danger)',
              }"
              :disabled="selectedKeys.size === 0"
              @click="confirmBatchDelete"
            >
              {{ t('topbar.deleteSelected', { count: selectedKeys.size }) }}
            </button>
            <button
              type="button"
              class="px-1.5 py-0.5 rounded vc-hover cursor-pointer text-[10.5px]"
              @click="
                selectMode = false;
                selectedKeys = new Set();
              "
            >
              {{ t('topbar.cancelSelect') }}
            </button>
          </template>
          <button
            type="button"
            class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded vc-hover cursor-pointer text-[11px]"
            :style="{ color: 'var(--vc-fg)' }"
            :disabled="isRunning"
            @click="
              emit('newSession');
              closePopover();
            "
          >
            <Plus class="w-3 h-3" />
            <span>{{ t('common.new') }}</span>
          </button>
        </div>
      </div>

      <!-- Full-Text Search Input -->
      <div
        class="flex items-center gap-1.5 px-2.5 py-1.5 border-b"
        :style="{ borderColor: 'var(--vc-border-subtle)' }"
      >
        <Loader2 v-if="isSearching" class="w-3.5 h-3.5 opacity-60 animate-spin shrink-0" />
        <Search v-else class="w-3.5 h-3.5 opacity-55 shrink-0" />
        <input
          v-model="searchQuery"
          type="text"
          class="flex-1 bg-transparent text-xs outline-none min-w-0"
          :placeholder="t('topbar.searchSessions')"
        />
        <button
          v-if="searchQuery"
          type="button"
          class="p-0.5 rounded vc-hover cursor-pointer opacity-60 hover:opacity-100"
          @click="searchQuery = ''"
        >
          <X class="w-3 h-3" />
        </button>
      </div>

      <!-- Scope & Archived Filters -->
      <div
        class="px-2 py-1 border-b flex items-center justify-between gap-1 text-[10.5px]"
        :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg)' }"
      >
        <div class="inline-flex items-center rounded p-0.5 gap-0.5" :style="{ backgroundColor: 'var(--vc-bg-elevated)' }">
          <button
            type="button"
            class="px-1.5 py-0.5 rounded cursor-pointer transition-colors"
            :style="
              scope === 'workspace'
                ? { backgroundColor: 'var(--vc-bg-selected)', color: 'var(--vc-fg)' }
                : { color: 'var(--vc-fg-muted)' }
            "
            @click="scope = 'workspace'"
          >
            {{ t('topbar.scopeWorkspace') }}
          </button>
          <button
            type="button"
            class="px-1.5 py-0.5 rounded cursor-pointer transition-colors"
            :style="
              scope === 'all'
                ? { backgroundColor: 'var(--vc-bg-selected)', color: 'var(--vc-fg)' }
                : { color: 'var(--vc-fg-muted)' }
            "
            @click="scope = 'all'"
          >
            {{ t('topbar.scopeAll') }}
          </button>
        </div>

        <button
          type="button"
          class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded cursor-pointer vc-hover"
          :style="
            showArchived
              ? { backgroundColor: 'var(--vc-bg-selected)', color: 'var(--vc-fg)' }
              : { color: 'var(--vc-fg-muted)' }
          "
          @click="showArchived = !showArchived"
        >
          <Archive class="w-3 h-3" />
          <span>{{ t('topbar.showArchived') }}</span>
        </button>
      </div>

      <!-- Body: Full-Text Search Results OR Time-Grouped List -->
      <div class="max-h-80 overflow-y-auto p-1 space-y-1">
        <!-- Search Results View -->
        <template v-if="searchResults !== null">
          <div
            v-for="hit in searchResults"
            :key="itemKey(hit.session)"
            class="group flex flex-col gap-1 px-2 py-1.5 rounded-md text-xs cursor-pointer vc-hover"
            :style="
              hit.session.id === activeSessionId
                ? { backgroundColor: 'var(--vc-bg-selected)' }
                : {}
            "
            @click="handleRowClick(hit.session)"
          >
            <div class="flex items-center justify-between gap-1.5">
              <div class="flex items-center gap-1.5 min-w-0 flex-1">
                <Pin v-if="hit.session.pinned" class="w-3 h-3 shrink-0" :style="{ color: 'var(--vc-brand)' }" />
                <MessageSquare v-else class="w-3.5 h-3.5 shrink-0 opacity-50" />
                <span class="truncate font-medium">
                  {{ hit.session.title === 'New Chat' ? t('topbar.newChat') : hit.session.title }}
                </span>
              </div>
              <span class="text-[10px] shrink-0" :style="{ color: 'var(--vc-fg-faint)' }">
                {{ formatRelativeTime(hit.session.updatedAt) }}
              </span>
            </div>

            <!-- Highlighted Match Snippets -->
            <div
              v-for="(snip, idx) in hit.snippets.slice(0, 2)"
              :key="idx"
              class="text-[10.5px] leading-snug line-clamp-2 pl-5 break-words"
              :style="{ color: 'var(--vc-fg-muted)' }"
            >
              <template v-for="(seg, si) in splitSnippet(snip)" :key="si">
                <mark
                  v-if="seg.hit"
                  class="rounded px-0.5 font-medium"
                  :style="{ backgroundColor: 'var(--vc-brand-soft)', color: 'var(--vc-brand)' }"
                >{{ seg.text }}</mark>
                <span v-else>{{ seg.text }}</span>
              </template>
            </div>

            <div class="flex flex-wrap items-center gap-1.5 pl-5 text-[10px]" :style="{ color: 'var(--vc-fg-faint)' }">
              <span v-if="scope === 'all' && hit.session.workspaceName" class="inline-flex items-center gap-0.5">
                <FolderOpen class="w-2.5 h-2.5" />
                {{ hit.session.workspaceName }}
              </span>
              <span v-if="hit.session.gitBranch" class="inline-flex items-center gap-0.5 font-mono">
                <GitBranch class="w-2.5 h-2.5" />
                {{ hit.session.gitBranch }}
              </span>
              <span>{{ t('topbar.messagesCount', { count: hit.session.messageCount }) }}</span>
            </div>
          </div>

          <div
            v-if="!isSearching && searchResults.length === 0"
            class="py-5 text-center text-xs"
            :style="{ color: 'var(--vc-fg-muted)' }"
          >
            {{ t('topbar.noMatchingSessions') }}
          </div>
        </template>

        <!-- Grouped History List -->
        <template v-else>
          <div v-for="group in groupedSessions" :key="group.key" class="space-y-0.5">
            <div
              class="px-2 pt-1 pb-0.5 text-[10px] font-medium uppercase tracking-wider"
              :style="{ color: 'var(--vc-fg-faint)' }"
            >
              {{ group.label }}
            </div>

            <div
              v-for="s in group.items"
              :key="itemKey(s)"
              class="group flex items-start justify-between gap-1.5 px-2 py-1.5 rounded-md text-xs cursor-pointer vc-hover"
              :style="
                s.id === activeSessionId
                  ? { backgroundColor: 'var(--vc-bg-selected)' }
                  : {}
              "
              @click="handleRowClick(s)"
            >
              <!-- Selection Checkbox or Icon -->
              <span class="pt-0.5 shrink-0">
                <template v-if="selectMode">
                  <CheckSquare
                    v-if="selectedKeys.has(itemKey(s))"
                    class="w-3.5 h-3.5"
                    :style="{ color: 'var(--vc-brand)' }"
                  />
                  <Square v-else class="w-3.5 h-3.5 opacity-50" />
                </template>
                <Pin v-else-if="s.pinned" class="w-3.5 h-3.5" :style="{ color: 'var(--vc-brand)' }" />
                <MessageSquare v-else class="w-3.5 h-3.5 opacity-50" />
              </span>

              <!-- Title + Metadata -->
              <div class="min-w-0 flex-1">
                <input
                  v-if="editingId === itemKey(s)"
                  ref="renameInputRef"
                  v-model="editingTitle"
                  type="text"
                  class="w-full px-1 py-0.5 rounded text-xs border outline-none"
                  :style="{
                    backgroundColor: 'var(--vc-bg)',
                    borderColor: 'var(--vc-brand)',
                    color: 'var(--vc-fg)',
                  }"
                  @click.stop
                  @keydown.enter.stop="commitRename(s)"
                  @keydown.escape.stop="editingId = null"
                  @blur="commitRename(s)"
                />
                <div v-else class="truncate font-medium flex items-center gap-1">
                  <span class="truncate">{{ s.title === 'New Chat' ? t('topbar.newChat') : s.title }}</span>
                  <span
                    v-if="s.archived"
                    class="px-1 rounded text-[9.5px] shrink-0"
                    :style="{ backgroundColor: 'var(--vc-bg)', color: 'var(--vc-fg-muted)' }"
                  >
                    {{ t('topbar.archivedBadge') }}
                  </span>
                </div>

                <div
                  class="text-[10px] flex flex-wrap items-center gap-x-1.5 gap-y-0.5 mt-0.5"
                  :style="{ color: 'var(--vc-fg-faint)' }"
                >
                  <span>{{ formatRelativeTime(s.updatedAt) }}</span>
                  <span>·</span>
                  <span>{{ t('topbar.messagesCount', { count: s.messageCount }) }}</span>
                  <span v-if="s.gitBranch" class="inline-flex items-center gap-0.5 font-mono truncate max-w-[90px]">
                    <GitBranch class="w-2.5 h-2.5 shrink-0" />
                    <span class="truncate">{{ s.gitBranch }}</span>
                  </span>
                  <span v-if="s.changedFilesCount && s.changedFilesCount > 0" class="inline-flex items-center gap-0.5">
                    <FileCode2 class="w-2.5 h-2.5 shrink-0" />
                    {{ t('topbar.filesChangedCount', { count: s.changedFilesCount }) }}
                  </span>
                  <span v-if="scope === 'all' && s.workspaceName" class="inline-flex items-center gap-0.5 truncate max-w-[90px]">
                    <FolderOpen class="w-2.5 h-2.5 shrink-0" />
                    <span class="truncate">{{ s.workspaceName }}</span>
                  </span>
                </div>
              </div>

              <!-- Row Hover Actions -->
              <div v-if="!selectMode && editingId !== itemKey(s)" class="flex items-center gap-0.5 shrink-0 pt-0.5">
                <Check
                  v-if="s.id === activeSessionId"
                  class="w-3.5 h-3.5 group-hover:hidden"
                  :style="{ color: 'var(--vc-brand)' }"
                />
                <button
                  type="button"
                  class="hidden group-hover:inline-flex p-1 rounded vc-hover cursor-pointer opacity-75 hover:opacity-100"
                  :title="s.pinned ? t('topbar.unpin') : t('topbar.pin')"
                  @click.stop="togglePin(s)"
                >
                  <PinOff v-if="s.pinned" class="w-3 h-3" />
                  <Pin v-else class="w-3 h-3" />
                </button>
                <button
                  type="button"
                  class="hidden group-hover:inline-flex p-1 rounded vc-hover cursor-pointer opacity-75 hover:opacity-100"
                  :title="t('topbar.rename')"
                  @click.stop="startRename(s)"
                >
                  <Pencil class="w-3 h-3" />
                </button>
                <button
                  type="button"
                  class="hidden group-hover:inline-flex p-1 rounded vc-hover cursor-pointer opacity-75 hover:opacity-100"
                  :title="t('topbar.exportMd')"
                  @click.stop="exportSession(s, 'markdown')"
                >
                  <Download class="w-3 h-3" />
                </button>
                <button
                  type="button"
                  class="hidden group-hover:inline-flex p-1 rounded vc-hover cursor-pointer opacity-75 hover:opacity-100"
                  :title="t('topbar.exportJson')"
                  @click.stop="exportSession(s, 'json')"
                >
                  <FileJson class="w-3 h-3" />
                </button>
                <button
                  type="button"
                  class="hidden group-hover:inline-flex p-1 rounded vc-hover cursor-pointer opacity-75 hover:opacity-100"
                  :title="t('topbar.forkSession')"
                  :disabled="isRunning"
                  @click.stop="
                    emit('forkSession', s.id, s.workspaceKey);
                    closePopover();
                  "
                >
                  <GitBranch class="w-3 h-3" />
                </button>
                <button
                  type="button"
                  class="hidden group-hover:inline-flex p-1 rounded vc-hover cursor-pointer opacity-75 hover:opacity-100"
                  :title="s.archived ? t('topbar.unarchive') : t('topbar.archive')"
                  @click.stop="toggleArchive(s)"
                >
                  <ArchiveRestore v-if="s.archived" class="w-3 h-3" />
                  <Archive v-else class="w-3 h-3" />
                </button>
                <button
                  type="button"
                  class="hidden group-hover:inline-flex p-1 rounded vc-hover cursor-pointer opacity-75 hover:opacity-100"
                  :title="t('topbar.deleteSession')"
                  @click.stop="emit('deleteSession', s.id, s.workspaceKey)"
                >
                  <Trash2 class="w-3 h-3" :style="{ color: 'var(--vc-danger)' }" />
                </button>
              </div>
            </div>
          </div>

          <div
            v-if="groupedSessions.length === 0"
            class="py-5 text-center text-xs"
            :style="{ color: 'var(--vc-fg-muted)' }"
          >
            {{ t('topbar.noMatchingSessions') }}
          </div>
        </template>
      </div>
    </div>
  </header>
</template>
