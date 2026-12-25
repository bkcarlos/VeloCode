<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { Brain, ChevronDown, ChevronRight } from 'lucide-vue-next';
import type { ThinkingDisplayMode } from '@shared/types';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  text: string;
  durationLabel: string;
  summaryHint?: string;
  isActive: boolean;
  displayMode: ThinkingDisplayMode;
}>();

const manualExpanded = ref<boolean | null>(null);
const bodyRef = ref<HTMLElement | null>(null);

// Reset manual override when a live thinking block finishes so auto-collapse engages smoothly
watch(
  () => props.isActive,
  (active, wasActive) => {
    if (wasActive && !active && props.displayMode === 'auto-collapse') {
      manualExpanded.value = null;
    }
  },
);

// Reset manual override if user switches displayMode preference in Settings
watch(
  () => props.displayMode,
  () => {
    manualExpanded.value = null;
  },
);

const isExpanded = computed(() => {
  if (manualExpanded.value !== null) {
    return manualExpanded.value;
  }
  if (props.displayMode === 'always-expand') {
    return true;
  }
  if (props.displayMode === 'intent-only') {
    return false;
  }
  // auto-collapse (default): stream live while active, auto-collapse on completion
  return props.isActive;
});

// Keep live streaming reasoning scrolled to the newest lines
watch(
  () => props.text,
  () => {
    if (props.isActive && isExpanded.value) {
      void nextTick(() => {
        if (bodyRef.value) {
          bodyRef.value.scrollTop = bodyRef.value.scrollHeight;
        }
      });
    }
  },
);

const headerLabel = computed(() => {
  if (props.isActive) {
    return props.durationLabel
      ? t('thinking.activeWithDuration', { duration: props.durationLabel })
      : t('chat.thinkingActive');
  }
  const base = props.durationLabel
    ? t('chat.thoughtFor', { duration: props.durationLabel })
    : t('chat.thoughtProcess');
  if (props.summaryHint) {
    return `${base} · ${props.summaryHint}`;
  }
  return base;
});

function toggleExpand(): void {
  manualExpanded.value = !isExpanded.value;
}
</script>

<template>
  <div class="text-xs">
    <button
      type="button"
      class="w-full group flex items-center gap-1.5 px-1.5 py-1 rounded-md text-left vc-hover cursor-pointer select-none"
      :style="{ color: 'var(--vc-fg-muted)' }"
      :title="isExpanded ? t('thinking.collapseTitle') : t('thinking.expandTitle')"
      @click="toggleExpand"
    >
      <Brain
        class="w-3.5 h-3.5 shrink-0"
        :class="{ 'vc-dot-running': isActive }"
        :style="{ color: isActive ? 'var(--vc-brand)' : 'var(--vc-fg-faint)' }"
      />
      <span
        class="truncate flex-1 min-w-0 text-[11.5px]"
        :class="{ 'vc-shimmer': isActive }"
        :style="{ color: isActive ? 'var(--vc-fg)' : 'var(--vc-fg-muted)' }"
      >
        {{ headerLabel }}
      </span>
      <component
        :is="isExpanded ? ChevronDown : ChevronRight"
        class="w-3.5 h-3.5 shrink-0 opacity-45 group-hover:opacity-90"
      />
    </button>

    <div
      v-if="isExpanded"
      ref="bodyRef"
      class="ml-[9px] pl-3 pr-2 py-1.5 mt-0.5 mb-1 border-l rounded-r-md text-[11.5px] whitespace-pre-wrap break-words leading-relaxed overflow-y-auto"
      :class="isActive ? 'max-h-44' : 'max-h-64'"
      :style="{
        borderColor: isActive ? 'var(--vc-brand-border)' : 'var(--vc-border)',
        backgroundColor: 'var(--vc-bg-subtle)',
        color: 'var(--vc-fg-muted)',
      }"
    >
      {{ text }}
    </div>
  </div>
</template>
