<script setup lang="ts">
import type { FileChangeRecord } from '@shared/types';
import DiffFileRow from './DiffFileRow.vue';

defineProps<{ changes: FileChangeRecord[] }>();
const emit = defineEmits<{
  openDiff: [changeId: string];
  ask: [prompt: string];
}>();
</script>

<template>
  <div
    v-if="changes.length"
    class="rounded-lg border text-xs overflow-hidden"
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
    data-testid="diff-review-card"
  >
    <DiffFileRow
      v-for="change in changes"
      :key="change.id"
      :change="change"
      @open-diff="emit('openDiff', change.id)"
      @ask="emit('ask', $event)"
    />
  </div>
</template>
