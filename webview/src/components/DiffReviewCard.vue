<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, watch } from 'vue';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  ExternalLink,
  FileDiff,
  Maximize2,
  Minimize2,
  Rows2,
  X,
} from 'lucide-vue-next';
import type {
  DiffReviewAction,
  FileChangeRecord,
  FileDiffDetail,
  FileReviewStatus,
} from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';
import DiffView from './DiffView.vue';

const { t } = useI18n();

const props = defineProps<{
  changes: FileChangeRecord[];
  checkpointUuid?: string;
}>();

const emit = defineEmits<{
  openDiff: [changeId: string];
  ask: [prompt: string];
  error: [message: string];
}>();

type DetailState = { status: 'loading' } | { status: 'unavailable' } | { status: 'ready'; detail: FileDiffDetail };

const collapsed = ref(false);
const fullscreen = ref(false);
const viewMode = ref<'unified' | 'split'>('unified');
const activeId = ref<string>(props.changes[0]?.id ?? '');
const details = reactive<Record<string, DetailState>>({});
const busy = ref(false);

const turnId = computed(() => props.changes[0]?.turnId ?? '');
const activeChange = computed(
  () => props.changes.find((c) => c.id === activeId.value) ?? props.changes[0],
);
const activeDetail = computed(() => (activeChange.value ? details[activeChange.value.id] : undefined));

watch(
  () => props.changes.map((c) => c.id).join(','),
  () => {
    if (!props.changes.some((c) => c.id === activeId.value)) {
      activeId.value = props.changes[0]?.id ?? '';
    }
  },
);

const totals = computed(() => {
  let added = 0;
  let removed = 0;
  for (const c of props.changes) {
    if (!c.reverted) {
      added += c.addedLines;
      removed += c.removedLines;
    }
  }
  return { added, removed };
});

const turnStatus = computed<FileReviewStatus>(() => {
  const statuses = props.changes.map((c) => c.reviewStatus ?? (c.reverted ? 'reverted' : 'pending'));
  if (statuses.some((s) => s === 'outdated')) return 'outdated';
  if (statuses.every((s) => s === 'applied')) return 'applied';
  if (statuses.every((s) => s === 'reverted')) return 'reverted';
  if (statuses.some((s) => s === 'partial' || s === 'reverted')) return 'partial';
  return 'pending';
});

const hasReviewable = computed(() =>
  props.changes.some((c) => (c.reviewStatus ?? 'pending') !== 'outdated'),
);

async function loadDetail(changeId: string): Promise<void> {
  if (!changeId) return;
  if (!details[changeId]) details[changeId] = { status: 'loading' };
  try {
    const res = await rpc('diff:get', { changeId });
    details[changeId] = res.available && res.detail ? { status: 'ready', detail: res.detail } : { status: 'unavailable' };
  } catch {
    details[changeId] = { status: 'unavailable' };
  }
}

// Load lazily when the card is expanded and refetch whenever the record version changes
watch(
  () => [collapsed.value, activeChange.value?.id, activeChange.value?.version] as const,
  ([isCollapsed, id, version]) => {
    if (isCollapsed || !id) return;
    const st = details[id];
    if (!st || (st.status === 'ready' && st.detail.version !== version)) {
      void loadDetail(id);
    }
  },
  { immediate: true },
);

async function reviewFile(action: DiffReviewAction, hunkIds?: number[]): Promise<void> {
  const change = activeChange.value;
  if (!change || busy.value) return;
  busy.value = true;
  try {
    const res = await rpc('diff:review', { changeId: change.id, action, hunkIds });
    if (res.detail) details[change.id] = { status: 'ready', detail: res.detail };
    if (!res.ok) emit('error', res.message);
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    busy.value = false;
  }
}

async function reviewTurn(action: DiffReviewAction): Promise<void> {
  if (!turnId.value || busy.value) return;
  busy.value = true;
  try {
    const res = await rpc('diff:reviewTurn', { turnId: turnId.value, action });
    if (res.errors.length > 0) emit('error', res.errors.join('\n'));
    for (const c of props.changes) {
      if (!collapsed.value && c.id === activeChange.value?.id) void loadDetail(c.id);
      else delete details[c.id];
    }
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    busy.value = false;
  }
}

function onAsk(selected: string): void {
  const rel = activeChange.value?.relativePath ?? '';
  emit('ask', t('diff.askPromptTemplate', { file: rel }) + `\n\`\`\`\n${selected}\n\`\`\`\n`);
}

function splitPath(relPath: string): { name: string; dir: string } {
  const clean = relPath.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx === -1 ? { name: clean, dir: '' } : { name: clean.slice(idx + 1), dir: clean.slice(0, idx) };
}

function statusColor(s: FileReviewStatus | undefined): string {
  switch (s) {
    case 'applied':
      return 'var(--vc-success)';
    case 'partial':
      return 'var(--vc-warn)';
    case 'reverted':
      return 'var(--vc-fg-faint)';
    case 'outdated':
      return 'var(--vc-danger)';
    default:
      return 'var(--vc-brand)';
  }
}

function statusLabel(s: FileReviewStatus | undefined): string {
  switch (s) {
    case 'applied':
      return t('diff.statusApplied');
    case 'partial':
      return t('diff.statusPartial');
    case 'reverted':
      return t('diff.statusReverted');
    case 'outdated':
      return t('diff.statusOutdated');
    default:
      return t('diff.statusPending');
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && fullscreen.value) fullscreen.value = false;
}
document.addEventListener('keydown', onKeydown);
onUnmounted(() => document.removeEventListener('keydown', onKeydown));
</script>

<template>
  <div v-if="changes.length > 0">
    <div v-if="fullscreen" class="fixed inset-0 z-40 bg-black/40" @click="fullscreen = false" />
    <div
      class="rounded-lg border text-xs overflow-hidden flex flex-col"
      :class="fullscreen ? 'fixed inset-2 z-50 shadow-2xl' : ''"
      :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
      data-testid="diff-review-card"
    >
      <!-- Header -->
      <div
        class="flex items-center justify-between gap-2 px-2.5 py-1.5 select-none shrink-0"
        :class="{ 'border-b': !collapsed }"
        :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg-subtle)' }"
      >
        <button
          type="button"
          class="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
          @click="collapsed = !collapsed"
        >
          <component :is="collapsed ? ChevronRight : ChevronDown" class="w-3.5 h-3.5 shrink-0 opacity-60" />
          <FileDiff class="w-3.5 h-3.5 shrink-0 opacity-75" />
          <span class="font-medium truncate">
            {{ changes.length === 1 ? t('changes.fileChangedOne') : t('changes.fileChangedMany', { count: changes.length }) }}
          </span>
          <span v-if="totals.added > 0 || totals.removed > 0" class="inline-flex items-center gap-1 font-mono text-[11px] shrink-0">
            <span v-if="totals.added > 0" :style="{ color: 'var(--vc-diff-add-fg)' }">+{{ totals.added }}</span>
            <span v-if="totals.removed > 0" :style="{ color: 'var(--vc-diff-del-fg)' }">-{{ totals.removed }}</span>
          </span>
          <span
            class="px-1.5 rounded-full text-[10px] border shrink-0"
            :style="{ color: statusColor(turnStatus), borderColor: statusColor(turnStatus) }"
          >
            {{ statusLabel(turnStatus) }}
          </span>
        </button>

        <div class="flex items-center gap-1 shrink-0">
          <button
            v-if="hasReviewable && turnStatus !== 'applied'"
            type="button"
            class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] border vc-hover cursor-pointer disabled:opacity-40"
            :style="{ borderColor: 'var(--vc-border)', color: 'var(--vc-success)' }"
            :title="t('diff.acceptAllTitle')"
            :disabled="busy"
            data-testid="diff-accept-all"
            @click="reviewTurn('accept')"
          >
            <Check class="w-3 h-3" />
            <span>{{ t('diff.acceptAll') }}</span>
          </button>
          <button
            v-if="hasReviewable && turnStatus !== 'reverted'"
            type="button"
            class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] border vc-hover cursor-pointer disabled:opacity-40"
            :style="{ borderColor: 'var(--vc-border)', color: 'var(--vc-fg-muted)' }"
            :title="t('changes.revertAllTitle')"
            :disabled="busy"
            data-testid="diff-reject-all"
            @click="reviewTurn('reject')"
          >
            <X class="w-3 h-3" />
            <span>{{ t('diff.rejectAll') }}</span>
          </button>
        </div>
      </div>

      <template v-if="!collapsed">
        <!-- File tabs -->
        <div
          class="flex items-center gap-0.5 px-1.5 pt-1 overflow-x-auto border-b shrink-0"
          :style="{ borderColor: 'var(--vc-border-subtle)' }"
          role="tablist"
        >
          <button
            v-for="change in changes"
            :key="change.id"
            type="button"
            role="tab"
            :aria-selected="change.id === activeChange?.id"
            class="flex items-center gap-1.5 px-2 py-1 rounded-t-md text-[11px] font-mono cursor-pointer shrink-0 border-b-2"
            :style="{
              borderColor: change.id === activeChange?.id ? 'var(--vc-brand)' : 'transparent',
              backgroundColor: change.id === activeChange?.id ? 'var(--vc-bg-selected)' : 'transparent',
              opacity: change.reverted ? 0.55 : 1,
            }"
            :title="change.relativePath"
            @click="activeId = change.id"
          >
            <span
              class="w-1.5 h-1.5 rounded-full shrink-0"
              :style="{ backgroundColor: statusColor(change.reviewStatus) }"
              :title="statusLabel(change.reviewStatus)"
            />
            <span class="font-semibold" :style="{ color: change.status === 'created' ? 'var(--vc-diff-add-fg)' : change.status === 'deleted' ? 'var(--vc-diff-del-fg)' : 'var(--vc-diff-mod-fg)' }">
              {{ change.status === 'created' ? 'A' : change.status === 'deleted' ? 'D' : 'M' }}
            </span>
            <span :class="{ 'line-through': change.reverted }" :style="{ color: 'var(--vc-fg)' }">
              {{ splitPath(change.relativePath).name }}
            </span>
            <span v-if="change.addedLines > 0" :style="{ color: 'var(--vc-diff-add-fg)' }">+{{ change.addedLines }}</span>
            <span v-if="change.removedLines > 0" :style="{ color: 'var(--vc-diff-del-fg)' }">-{{ change.removedLines }}</span>
          </button>
        </div>

        <!-- Active file toolbar -->
        <div
          v-if="activeChange"
          class="flex items-center justify-between gap-2 px-2.5 py-1 shrink-0"
          :style="{ color: 'var(--vc-fg-muted)' }"
        >
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="font-mono text-[10.5px] truncate" :title="activeChange.relativePath">
              {{ splitPath(activeChange.relativePath).name }}
            </span>
            <span
              class="px-1.5 rounded text-[10px] shrink-0"
              :style="{ color: statusColor(activeChange.reviewStatus), backgroundColor: 'var(--vc-bg-subtle)' }"
              data-testid="diff-file-status"
            >
              {{ statusLabel(activeChange.reviewStatus) }}
            </span>
          </div>
          <div class="flex items-center gap-0.5 shrink-0">
            <template v-if="activeChange.reviewStatus !== 'outdated' && activeDetail?.status === 'ready'">
              <button
                v-if="activeChange.reviewStatus !== 'applied'"
                type="button"
                class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10.5px] vc-hover cursor-pointer disabled:opacity-40"
                :style="{ color: 'var(--vc-success)' }"
                :disabled="busy"
                :title="t('diff.acceptFileTitle')"
                @click="reviewFile('accept')"
              >
                <Check class="w-3 h-3" />
                <span>{{ t('diff.acceptFile') }}</span>
              </button>
              <button
                v-if="activeChange.reviewStatus !== 'reverted'"
                type="button"
                class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10.5px] vc-hover cursor-pointer disabled:opacity-40"
                :style="{ color: 'var(--vc-danger)' }"
                :disabled="busy"
                :title="t('changes.revertFileTitle')"
                @click="reviewFile('reject')"
              >
                <X class="w-3 h-3" />
                <span>{{ t('diff.rejectFile') }}</span>
              </button>
              <span class="opacity-25 select-none px-0.5">|</span>
            </template>
            <button
              type="button"
              class="p-1 rounded vc-hover cursor-pointer"
              :title="viewMode === 'unified' ? t('diff.splitView') : t('diff.unifiedView')"
              @click="viewMode = viewMode === 'unified' ? 'split' : 'unified'"
            >
              <component :is="viewMode === 'unified' ? Columns2 : Rows2" class="w-3 h-3" />
            </button>
            <button
              type="button"
              class="p-1 rounded vc-hover cursor-pointer"
              :title="fullscreen ? t('diff.exitFullscreen') : t('diff.fullscreen')"
              @click="fullscreen = !fullscreen"
            >
              <component :is="fullscreen ? Minimize2 : Maximize2" class="w-3 h-3" />
            </button>
            <button
              type="button"
              class="p-1 rounded vc-hover cursor-pointer opacity-70 hover:opacity-100"
              :title="t('changes.openDiffTitle')"
              @click="emit('openDiff', activeChange.id)"
            >
              <ExternalLink class="w-3 h-3" />
            </button>
          </div>
        </div>

        <!-- Outdated warning -->
        <div
          v-if="activeChange?.reviewStatus === 'outdated'"
          class="flex items-start gap-1.5 mx-2.5 mb-1.5 px-2 py-1 rounded text-[11px]"
          :style="{ backgroundColor: 'var(--vc-danger-soft)', color: 'var(--vc-danger)' }"
        >
          <AlertTriangle class="w-3.5 h-3.5 shrink-0 mt-px" />
          <span>{{ t('diff.outdatedHint') }}</span>
        </div>

        <!-- Diff body -->
        <div class="min-h-0 overflow-auto" :class="fullscreen ? 'flex-1' : 'max-h-[420px]'">
          <div
            v-if="!activeDetail || activeDetail.status === 'loading'"
            class="px-3 py-2"
            :style="{ color: 'var(--vc-fg-muted)' }"
          >
            {{ t('diff.loading') }}
          </div>
          <div
            v-else-if="activeDetail.status === 'unavailable'"
            class="px-3 py-2 text-[11px]"
            :style="{ color: 'var(--vc-fg-muted)' }"
          >
            {{ t('diff.unavailable') }}
          </div>
          <DiffView
            v-else
            :detail="activeDetail.detail"
            :view-mode="viewMode"
            :busy="busy"
            @review="reviewFile"
            @ask="onAsk"
          />
        </div>
      </template>
    </div>
  </div>
</template>
