<script setup lang="ts">
import { computed, ref } from 'vue';
import { Brain, ChevronDown, ChevronRight, ExternalLink, Settings2 } from 'lucide-vue-next';
import type { MemoryItem, MemoryState } from '@shared/types';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  state: MemoryState;
  excluded: string[];
}>();

const emit = defineEmits<{
  toggleSession: [id: string, excluded: boolean];
  manage: [];
  openSource: [id: string];
}>();

const expanded = ref(false);

const enabledItems = computed(() => props.state.items.filter((i) => i.enabled));
const excludedSet = computed(() => new Set(props.excluded));
const activeProject = computed(
  () => enabledItems.value.filter((i) => i.scope === 'project' && !excludedSet.value.has(i.id)).length,
);
const activeUser = computed(
  () => enabledItems.value.filter((i) => i.scope === 'user' && !excludedSet.value.has(i.id)).length,
);

const groups = computed(() => {
  const project = enabledItems.value.filter((i) => i.scope === 'project');
  const user = enabledItems.value.filter((i) => i.scope === 'user');
  return [
    { key: 'project', label: t('memory.projectRules'), items: project },
    { key: 'user', label: t('memory.personalPrefs'), items: user },
  ].filter((g) => g.items.length > 0);
});

function itemLabel(item: MemoryItem): string {
  return item.kind === 'rule-file' ? item.title : item.content.split('\n')[0];
}
</script>

<template>
  <div
    v-if="enabledItems.length > 0"
    class="rounded-lg border text-[11.5px] overflow-hidden"
    :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg-subtle)' }"
    data-testid="memory-banner"
  >
    <div class="flex items-center justify-between gap-2 px-2.5 py-1.5">
      <button
        type="button"
        class="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
        :title="t('memory.bannerTitle')"
        @click="expanded = !expanded"
      >
        <component :is="expanded ? ChevronDown : ChevronRight" class="w-3 h-3 shrink-0 opacity-60" />
        <Brain class="w-3.5 h-3.5 shrink-0" :style="{ color: 'var(--vc-brand)' }" />
        <span class="truncate" :style="{ color: 'var(--vc-fg-muted)' }">
          {{ t('memory.loadedSummary', { project: activeProject, user: activeUser }) }}
        </span>
      </button>
      <button
        type="button"
        class="p-1 rounded vc-hover cursor-pointer opacity-70 hover:opacity-100 shrink-0"
        :title="t('memory.manage')"
        @click="emit('manage')"
      >
        <Settings2 class="w-3 h-3" />
      </button>
    </div>

    <div v-if="expanded" class="border-t px-2.5 py-1.5 space-y-2" :style="{ borderColor: 'var(--vc-border-subtle)' }">
      <div class="text-[10.5px]" :style="{ color: 'var(--vc-fg-faint)' }">{{ t('memory.sessionToggleHint') }}</div>
      <div v-for="group in groups" :key="group.key" class="space-y-1">
        <div class="text-[10.5px] font-medium" :style="{ color: 'var(--vc-fg-muted)' }">{{ group.label }}</div>
        <label
          v-for="item in group.items"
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
            <span class="block truncate" :style="{ color: 'var(--vc-fg)' }" :title="item.content">{{ itemLabel(item) }}</span>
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
