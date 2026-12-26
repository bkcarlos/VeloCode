<script setup lang="ts">
import { computed, ref } from 'vue';

// Keep a stable scroll anchor while unmounting expensive off-screen render trees.
// Older Chromium hosts without this event retain CSS-only content-visibility.
const props = defineProps<{ virtual: boolean }>();
const skipped = ref(false);
const height = ref(0);
const placeholder = computed(() => props.virtual && skipped.value && height.value > 0);

function visibilityChanged(event: Event): void {
  const el = event.currentTarget as HTMLElement;
  if (event.target !== el) return;
  const hidden = (event as Event & { skipped: boolean }).skipped;
  if (hidden && props.virtual) {
    if (el.contains(document.activeElement) || el.querySelector('[aria-modal="true"]')) return;
    height.value = el.getBoundingClientRect().height;
  }
  skipped.value = hidden;
}
</script>

<template>
  <div
    :class="{ 'vc-cv': virtual }"
    :style="placeholder ? { height: `${height}px` } : undefined"
    @contentvisibilityautostatechange="visibilityChanged"
  >
    <slot v-if="!placeholder" />
  </div>
</template>
