<script setup lang="ts">
import { computed, ref } from 'vue';
import { ChevronDown, ChevronRight, FileDiff } from 'lucide-vue-next';
import type { FileChangeRecord } from '@shared/types';
import { useI18n } from '../i18n';
import DiffFileRow from './DiffFileRow.vue';

const { t } = useI18n();
const props = defineProps<{ changes: FileChangeRecord[] }>();
const emit = defineEmits<{
  openDiff: [changeId: string];
  ask: [prompt: string];
}>();

const collapsed = ref(false);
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
</script>

<template>
  <div
    v-if="changes.length"
    class="rounded-lg border text-xs overflow-hidden"
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
    data-testid="diff-review-card"
  >
    <button
      type="button"
      class="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left cursor-pointer select-none"
      :style="{ backgroundColor: 'var(--vc-bg-subtle)' }"
      :aria-expanded="!collapsed"
      @click="collapsed = !collapsed"
    >
      <component :is="collapsed ? ChevronRight : ChevronDown" class="w-3.5 h-3.5 shrink-0 opacity-60" />
      <FileDiff class="w-3.5 h-3.5 shrink-0 opacity-75" />
      <span class="font-medium truncate">
        {{ changes.length === 1 ? t('changes.fileChangedOne') : t('changes.fileChangedMany', { count: changes.length }) }}
      </span>
      <span v-if="totals.added" class="font-mono text-[11px] text-(--vc-diff-add-fg)">+{{ totals.added }}</span>
      <span v-if="totals.removed" class="font-mono text-[11px] text-(--vc-diff-del-fg)">-{{ totals.removed }}</span>
    </button>
    <div v-show="!collapsed">
      <DiffFileRow
        v-for="change in changes"
        :key="change.id"
        :change="change"
        @open-diff="emit('openDiff', change.id)"
        @ask="emit('ask', $event)"
      />
    </div>
  </div>
</template>
