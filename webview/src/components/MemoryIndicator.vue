<script setup lang="ts">
import { computed, ref } from 'vue';
import { Brain, ExternalLink } from 'lucide-vue-next';
import type { MemoryItem, MemoryState } from '@shared/types';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  state: MemoryState;
  excluded: string[];
  historyOpen: boolean;
}>();

const emit = defineEmits<{
  toggleSession: [id: string, excluded: boolean];
  manage: [];
  openSource: [id: string];
}>();

const expanded = ref(false);

function manage(): void {
  expanded.value = false;
  emit('manage');
}

function onFocusOut(event: FocusEvent): void {
  if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) {
    expanded.value = false;
  }
}

const enabledItems = computed(() => props.state.items.filter((i) => i.enabled));
const excludedSet = computed(() => new Set(props.excluded));
const activeProject = computed(
  () => enabledItems.value.filter((i) => !excludedSet.value.has(i.id)).length,
);

function itemLabel(item: MemoryItem): string {
  return item.kind === 'rule-file' ? item.title : item.content.split('\n')[0];
}
</script>

<template>
  <div
    class="flex items-center h-9"
    @mouseenter="expanded = true"
    @mouseleave="expanded = false"
    @focusout="onFocusOut"
    @keydown.esc="expanded = false"
  >
    <button
      type="button"
      class="flex items-center gap-1 p-1.5 rounded-md vc-hover cursor-pointer text-[11px] tabular-nums"
      :style="{ color: activeProject ? 'var(--vc-brand)' : 'var(--vc-fg-muted)' }"
      :aria-label="`${t('memory.loadedSummary', { project: activeProject })}. ${t('memory.manage')}`"
      :aria-expanded="expanded && !historyOpen"
      data-testid="memory-indicator"
      @focus="expanded = true"
      @dblclick="manage"
      @keydown.enter.prevent="manage"
      @keydown.space.prevent="manage"
    >
      <Brain class="w-4 h-4" />
      <span>{{ activeProject }}</span>
    </button>

    <div
      v-if="expanded && !historyOpen"
      class="absolute right-2 top-full z-30 w-[320px] max-w-[calc(100vw-16px)] max-h-[60vh] overflow-y-auto rounded-lg border shadow-2xl p-2.5 space-y-2 text-[11.5px]"
      :style="{ backgroundColor: 'var(--vc-bg-elevated)', borderColor: 'var(--vc-border)' }"
      data-testid="memory-details"
    >
      <div class="font-medium">{{ t('memory.loadedSummary', { project: activeProject }) }}</div>
      <div class="text-[10.5px]" :style="{ color: 'var(--vc-fg-muted)' }">
        {{ t('memory.indicatorHint') }}
        <span v-if="enabledItems.length">{{ t('memory.sessionToggleHint') }}</span>
      </div>
      <div v-if="enabledItems.length" class="space-y-1">
        <label
          v-for="item in enabledItems"
          :key="item.id"
          class="flex items-start gap-1.5 cursor-pointer group"
          :style="{ opacity: excludedSet.has(item.id) ? 0.55 : 1 }"
        >
          <input
            type="checkbox"
            class="mt-0.5 shrink-0 cursor-pointer"
            :checked="!excludedSet.has(item.id)"
            data-testid="memory-session-toggle"
            @change="emit('toggleSession', item.id, !($event.target as HTMLInputElement).checked)"
          />
          <span class="min-w-0 flex-1">
            <span class="whitespace-pre-wrap break-words line-clamp-3" :style="{ color: 'var(--vc-fg)' }" :title="item.content">{{ itemLabel(item) }}</span>
            <span class="block text-[10px] font-mono truncate" :style="{ color: 'var(--vc-fg-faint)' }">
              {{ item.source }}{{ item.appliesTo ? ` · ${t('memory.appliesTo', { dir: item.appliesTo })}` : '' }}
            </span>
          </span>
          <button
            type="button"
            class="p-0.5 rounded vc-hover cursor-pointer opacity-0 group-hover:opacity-80 shrink-0"
            :title="t('memory.openSource')"
            @click.prevent="emit('openSource', item.id)"
          >
            <ExternalLink class="w-3 h-3" />
          </button>
        </label>
      </div>
    </div>
  </div>
</template>
