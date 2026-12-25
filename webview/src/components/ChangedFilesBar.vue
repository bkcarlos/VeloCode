<script setup lang="ts">
import { computed, ref } from 'vue';
import { ChevronDown, ChevronRight, FileDiff, RotateCcw, Undo2 } from 'lucide-vue-next';
import type { FileChangeRecord } from '@shared/types';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  changes: FileChangeRecord[];
  checkpointUuid?: string;
}>();

const emit = defineEmits<{
  openDiff: [changeId: string];
  revertFile: [changeId: string];
  rewindTurn: [turnId: string, checkpointUuid?: string];
}>();

const collapsed = ref(false);

const turnId = computed(() => props.changes[0]?.turnId ?? '');
const hasActiveChanges = computed(() => props.changes.some((c) => !c.reverted));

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

function splitPath(relPath: string): { name: string; dir: string } {
  const clean = relPath.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  if (idx === -1) {
    return { name: clean, dir: '' };
  }
  return { name: clean.slice(idx + 1), dir: clean.slice(0, idx) };
}
</script>

<template>
  <div
    v-if="changes.length > 0"
    class="rounded-lg border text-xs overflow-hidden"
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
  >
    <!-- Header Summary Row -->
    <div
      class="flex items-center justify-between gap-2 px-2.5 py-1.5 select-none"
      :class="{ 'border-b': !collapsed }"
      :style="{
        borderColor: 'var(--vc-border-subtle)',
        backgroundColor: 'var(--vc-bg-subtle)',
      }"
    >
      <button
        type="button"
        class="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
        @click="collapsed = !collapsed"
      >
        <component
          :is="collapsed ? ChevronRight : ChevronDown"
          class="w-3.5 h-3.5 shrink-0 opacity-60"
        />
        <FileDiff class="w-3.5 h-3.5 shrink-0 opacity-75" />
        <span class="font-medium truncate">
          {{
            changes.length === 1
              ? t('changes.fileChangedOne')
              : t('changes.fileChangedMany', { count: changes.length })
          }}
        </span>
        <span
          v-if="totals.added > 0 || totals.removed > 0"
          class="inline-flex items-center gap-1 font-mono text-[11px] shrink-0"
        >
          <span v-if="totals.added > 0" :style="{ color: 'var(--vc-diff-add-fg)' }">
            +{{ totals.added }}
          </span>
          <span v-if="totals.removed > 0" :style="{ color: 'var(--vc-diff-del-fg)' }">
            -{{ totals.removed }}
          </span>
        </span>
      </button>

      <button
        v-if="hasActiveChanges && turnId"
        type="button"
        class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] border vc-hover cursor-pointer shrink-0"
        :style="{ borderColor: 'var(--vc-border)', color: 'var(--vc-fg-muted)' }"
        :title="t('changes.revertAllTitle')"
        @click="emit('rewindTurn', turnId, checkpointUuid)"
      >
        <RotateCcw class="w-3 h-3" />
        <span>{{ t('changes.revertAll') }}</span>
      </button>
    </div>

    <!-- Changed Files List -->
    <div v-if="!collapsed" class="divide-y" :style="{ borderColor: 'var(--vc-border-subtle)' }">
      <div
        v-for="change in changes"
        :key="change.id"
        class="group flex items-center justify-between gap-2 px-2.5 py-1.5 vc-hover"
        :class="{ 'opacity-45 line-through': change.reverted }"
      >
        <button
          type="button"
          class="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
          :title="t('changes.openDiffTitle')"
          @click="emit('openDiff', change.id)"
        >
          <span
            class="w-4 h-4 rounded flex items-center justify-center text-[10px] font-mono font-semibold uppercase shrink-0"
            :style="{
              backgroundColor:
                change.status === 'created'
                  ? 'var(--vc-diff-add-bg)'
                  : change.status === 'deleted'
                    ? 'var(--vc-diff-del-bg)'
                    : 'rgba(96, 165, 250, 0.14)',
              color:
                change.status === 'created'
                  ? 'var(--vc-diff-add-fg)'
                  : change.status === 'deleted'
                    ? 'var(--vc-diff-del-fg)'
                    : 'var(--vc-diff-mod-fg)',
            }"
          >
            {{ change.status === 'created' ? 'A' : change.status === 'deleted' ? 'D' : 'M' }}
          </span>

          <div class="flex items-baseline gap-1.5 min-w-0 flex-1 font-mono text-[11.5px]">
            <span class="font-medium truncate shrink-0 max-w-[60%]" :style="{ color: 'var(--vc-fg)' }">
              {{ splitPath(change.relativePath).name }}
            </span>
            <span
              v-if="splitPath(change.relativePath).dir"
              class="text-[10.5px] truncate"
              :style="{ color: 'var(--vc-fg-faint)' }"
            >
              {{ splitPath(change.relativePath).dir }}
            </span>
          </div>
        </button>

        <div class="flex items-center gap-2 shrink-0">
          <span class="font-mono text-[11px]">
            <span v-if="change.addedLines > 0" :style="{ color: 'var(--vc-diff-add-fg)' }">
              +{{ change.addedLines }}
            </span>
            <span
              v-if="change.removedLines > 0"
              class="ml-1"
              :style="{ color: 'var(--vc-diff-del-fg)' }"
            >
              -{{ change.removedLines }}
            </span>
          </span>
          <button
            v-if="!change.reverted"
            type="button"
            class="p-1 rounded vc-hover cursor-pointer opacity-60 group-hover:opacity-100"
            :title="t('changes.revertFileTitle')"
            @click="emit('revertFile', change.id)"
          >
            <Undo2 class="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
