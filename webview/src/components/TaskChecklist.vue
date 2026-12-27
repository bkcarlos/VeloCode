<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  ListTodo,
  Loader2,
} from 'lucide-vue-next';
import type { TaskPlanState } from '@shared/types';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  plan: TaskPlanState;
  step?: number;
  isStreaming?: boolean;
}>();

const task = computed(() => props.step === undefined ? undefined : props.plan.items[props.step]);
const manualExpanded = ref<boolean | null>(null);

const totalCount = computed(() => props.plan.items.length);
const completedCount = computed(
  () => props.plan.items.filter((i) => i.status === 'completed').length,
);
const allDone = computed(
  () => totalCount.value > 0 && completedCount.value === totalCount.value,
);
const progressPct = computed(() =>
  totalCount.value > 0 ? Math.round((completedCount.value / totalCount.value) * 100) : 0,
);

const isExpanded = computed(() => {
  if (manualExpanded.value !== null) {
    return manualExpanded.value;
  }
  return !task.value && Boolean(props.isStreaming || !allDone.value);
});
</script>

<template>
  <div
    v-if="plan.items.length > 0"
    class="overflow-hidden text-xs"
    :class="task ? 'border-b' : 'rounded-lg border'"
    :style="{
      borderColor: allDone ? 'var(--vc-border-subtle)' : 'var(--vc-border)',
      backgroundColor: task ? 'transparent' : 'var(--vc-bg-elevated)',
    }"
  >
    <button
      type="button"
      class="w-full flex items-center gap-2 px-2.5 py-1.5 text-left vc-hover cursor-pointer select-none"
      :aria-expanded="isExpanded"
      :title="plan.title || t('plan.defaultTitle')"
      @click="manualExpanded = !isExpanded"
    >
      <Check v-if="task?.status === 'completed'" class="w-4 h-4 shrink-0 text-(--vc-success)" />
      <Loader2 v-else-if="task?.status === 'in_progress' && isStreaming" class="w-4 h-4 shrink-0 animate-spin text-(--vc-brand)" />
      <Circle v-else-if="task" class="w-3.5 h-3.5 shrink-0 text-(--vc-brand)" />
      <ListTodo
        v-else
        class="w-3.5 h-3.5 shrink-0"
        :style="{ color: allDone ? 'var(--vc-success)' : 'var(--vc-brand)' }"
      />
      <span v-if="task" class="flex-1 min-w-0 break-words font-semibold">
        {{ task.status === 'in_progress' && task.activeForm ? task.activeForm : task.content }}
      </span>
      <span v-else class="font-medium truncate flex-1 min-w-0 text-[12px]" :style="{ color: 'var(--vc-fg)' }">
        {{ plan.title || t('plan.defaultTitle') }}
      </span>
      <span
        v-if="!task"
        class="font-mono text-[10.5px] px-1.5 py-0.2 rounded shrink-0"
        :style="{
          backgroundColor: allDone ? 'var(--vc-success-soft)' : 'var(--vc-bg-subtle)',
          color: allDone ? 'var(--vc-success)' : 'var(--vc-fg-muted)',
        }"
      >
        {{ completedCount }}/{{ totalCount }}
      </span>
      <component
        :is="isExpanded ? ChevronDown : ChevronRight"
        class="w-3.5 h-3.5 shrink-0 opacity-50"
      />
    </button>

    <!-- Subtle Progress Bar -->
    <div v-if="!task" class="h-[2px] w-full" :style="{ backgroundColor: 'var(--vc-border-subtle)' }">
      <div
        class="h-full transition-all duration-300"
        :style="{
          width: `${progressPct}%`,
          backgroundColor: allDone ? 'var(--vc-success)' : 'var(--vc-brand)',
        }"
      />
    </div>

    <ul v-if="isExpanded" class="px-2.5 py-2 space-y-1.5">
      <li
        v-for="item in plan.items"
        :key="item.id"
        class="flex items-start gap-2 leading-snug"
      >
        <span class="shrink-0 mt-0.5 flex items-center justify-center w-3.5 h-3.5">
          <Check
            v-if="item.status === 'completed'"
            class="w-3.5 h-3.5"
            :style="{ color: 'var(--vc-success)' }"
          />
          <Loader2
            v-else-if="item.status === 'in_progress'"
            class="w-3.5 h-3.5 animate-spin"
            :style="{ color: 'var(--vc-brand)' }"
          />
          <Circle
            v-else
            class="w-3 h-3"
            :style="{ color: 'var(--vc-fg-faint)' }"
          />
        </span>

        <span
          class="text-[11.5px] break-words flex-1 min-w-0"
          :class="{
            'line-through opacity-60': item.status === 'completed',
            'font-medium': item.status === 'in_progress',
          }"
          :style="{
            color:
              item.status === 'in_progress'
                ? 'var(--vc-fg)'
                : item.status === 'completed'
                  ? 'var(--vc-fg-muted)'
                  : 'var(--vc-fg-muted)',
          }"
        >
          {{ item.status === 'in_progress' && item.activeForm ? item.activeForm : item.content }}
        </span>
      </li>
    </ul>
  </div>
</template>
