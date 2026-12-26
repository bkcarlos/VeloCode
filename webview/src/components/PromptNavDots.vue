<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { ChevronsDown, ChevronsUp } from 'lucide-vue-next';
import { useI18n } from '../i18n';
import type { PromptNavItem } from '@shared/promptNav';

/**
 * REQ-11: right-edge prompt navigation dots. One dot per user prompt; hover shows the turn number
 * and a 1-2 line preview, click smooth-scrolls that prompt to the top of the viewport. The active
 * dot follows the viewport (IntersectionObserver in the parent). Hidden for <= 2 turns; low-opacity
 * until hovered/scrolling; scrollable with top/latest shortcuts for very long conversations.
 */

const { t } = useI18n();

const props = defineProps<{
  items: PromptNavItem[];
  activeId: string | null;
  scrolling: boolean;
}>();

const emit = defineEmits<{
  jump: [id: string];
  top: [];
  latest: [];
}>();

const hovered = ref(false);
const hoverItem = ref<{ item: PromptNavItem; top: number } | null>(null);
const listRef = ref<HTMLElement | null>(null);

const visible = computed(() => props.items.length > 2);
const long = computed(() => props.items.length > 30);
const revealed = computed(() => hovered.value || props.scrolling);

function onDotEnter(e: MouseEvent, item: PromptNavItem): void {
  const target = e.currentTarget as HTMLElement;
  const host = target.closest('[data-prompt-nav]') as HTMLElement | null;
  const top = host ? target.getBoundingClientRect().top - host.getBoundingClientRect().top : 0;
  hoverItem.value = { item, top };
}

// Keep the active dot in view inside the scrollable list
watch(
  () => props.activeId,
  (id) => {
    if (!id || !long.value) return;
    void nextTick(() => {
      const el = listRef.value?.querySelector<HTMLElement>(`[data-dot-id="${id}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    });
  },
);
</script>

<template>
  <div
    v-if="visible"
    data-prompt-nav
    class="absolute right-0.5 top-1/2 -translate-y-1/2 z-10 flex flex-col items-center py-1.5 px-0.5 rounded-full transition-opacity duration-200"
    :style="{
      opacity: revealed ? 1 : 0.35,
      backgroundColor: revealed ? 'var(--vc-bg-elevated)' : 'transparent',
      boxShadow: revealed ? '0 1px 6px rgba(0,0,0,0.25)' : 'none',
    }"
    data-testid="prompt-nav"
    @mouseenter="hovered = true"
    @mouseleave="
      hovered = false;
      hoverItem = null;
    "
  >
    <button
      v-if="long"
      type="button"
      class="p-0.5 rounded-full vc-hover cursor-pointer"
      :title="t('promptNav.top')"
      @click="emit('top')"
    >
      <ChevronsUp class="w-3 h-3" />
    </button>
    <div
      ref="listRef"
      class="flex flex-col items-center gap-1 py-0.5"
      :class="long ? 'max-h-[50vh] overflow-y-auto vc-no-scrollbar' : ''"
    >
      <button
        v-for="item in items"
        :key="item.id"
        type="button"
        class="w-3 h-3 flex items-center justify-center cursor-pointer shrink-0"
        :data-dot-id="item.id"
        :aria-label="t('promptNav.jumpTo', { index: item.index })"
        :aria-current="item.id === activeId ? 'true' : undefined"
        data-testid="prompt-dot"
        @mouseenter="onDotEnter($event, item)"
        @click="emit('jump', item.id)"
      >
        <span
          class="rounded-full transition-all duration-150"
          :style="{
            width: item.id === activeId ? '7px' : '5px',
            height: item.id === activeId ? '7px' : '5px',
            backgroundColor: item.id === activeId ? 'var(--vc-brand)' : 'var(--vc-fg-faint)',
          }"
        />
      </button>
    </div>
    <button
      v-if="long"
      type="button"
      class="p-0.5 rounded-full vc-hover cursor-pointer"
      :title="t('promptNav.latest')"
      @click="emit('latest')"
    >
      <ChevronsDown class="w-3 h-3" />
    </button>

    <!-- Hover preview (left of the dot) -->
    <div
      v-if="hoverItem && hovered"
      class="absolute right-full mr-2 w-56 rounded-md border px-2 py-1.5 text-[11px] shadow-lg pointer-events-none"
      :style="{
        top: `${Math.max(0, hoverItem.top - 10)}px`,
        backgroundColor: 'var(--vc-bg-elevated)',
        borderColor: 'var(--vc-border)',
        color: 'var(--vc-fg)',
      }"
    >
      <div class="text-[10px] font-medium mb-0.5" :style="{ color: 'var(--vc-fg-muted)' }">
        {{ t('promptNav.turn', { index: hoverItem.item.index }) }}
      </div>
      <div class="line-clamp-2 break-words">{{ hoverItem.item.preview || '…' }}</div>
    </div>
  </div>
</template>

<style scoped>
.vc-no-scrollbar {
  scrollbar-width: none;
}
.vc-no-scrollbar::-webkit-scrollbar {
  display: none;
}
</style>
