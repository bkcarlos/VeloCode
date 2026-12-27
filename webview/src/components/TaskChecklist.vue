<script setup lang="ts">
import { computed } from 'vue';
import { Check, Circle, Loader2 } from 'lucide-vue-next';
import type { TaskPlanState } from '@shared/types';

const props = defineProps<{
  plan: TaskPlanState;
  step?: number;
}>();

const items = computed(() => {
  const { plan, step } = props;
  return step === undefined ? plan.items : plan.items.slice(step, step + 1);
});
</script>

<template>
  <ul v-if="items.length" class="min-w-0 text-xs" :aria-label="plan.title">
    <li
      v-for="item in items"
      :key="item.id"
      class="flex items-center gap-2 px-2.5 py-1.5 border-b"
      :style="{ borderColor: 'var(--vc-border-subtle)' }"
    >
      <Check v-if="item.status === 'completed'" class="size-3.5 shrink-0" :style="{ color: 'var(--vc-success)' }" />
      <Loader2 v-else-if="item.status === 'in_progress'" class="size-3.5 shrink-0 animate-spin" :style="{ color: 'var(--vc-brand)' }" />
      <Circle v-else class="size-3.5 shrink-0" :style="{ color: 'var(--vc-fg-faint)' }" />
      <span
        class="truncate font-medium"
        :style="{ color: item.status === 'in_progress' ? 'var(--vc-fg)' : 'var(--vc-fg-muted)' }"
        :title="item.content"
      >
        {{ item.status === 'in_progress' && item.activeForm ? item.activeForm : item.content }}
      </span>
    </li>
  </ul>
</template>
