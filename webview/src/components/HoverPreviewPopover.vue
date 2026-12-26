<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import { ExternalLink, Pin, PinOff, X } from 'lucide-vue-next';
import { useI18n } from '../i18n';

/**
 * Unified hover-preview popover shared by code references (REQ-08), `read file` labels (REQ-09)
 * and image previews (REQ-10):
 *  - opens after a 200ms hover delay (no accidental popups), stays open while the pointer is
 *    inside the popover (scroll / copy), closes with a short grace period;
 *  - optional click-to-pin with an explicit unpin / close control;
 *  - secondary "open in editor" action in the top-right corner.
 */

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    title?: string;
    subtitle?: string;
    /** Show the "open in editor" secondary action */
    openable?: boolean;
    /** Clicking the trigger pins the popover (otherwise the click is left to the parent) */
    pinOnClick?: boolean;
    disabled?: boolean;
    delay?: number;
    width?: number;
  }>(),
  { pinOnClick: true, delay: 200, width: 460 },
);

const emit = defineEmits<{
  openEditor: [];
  show: [];
  hide: [];
}>();

const open = ref(false);
const pinned = ref(false);
const triggerRef = ref<HTMLElement | null>(null);
const popRef = ref<HTMLElement | null>(null);
const pos = ref<{ top: number; bottom: number; left: number; maxHeight: number; placeAbove: boolean }>({
  top: 0,
  bottom: 0,
  left: 0,
  maxHeight: 320,
  placeAbove: false,
});
let showTimer: ReturnType<typeof setTimeout> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;

const popWidth = computed(() => Math.min(props.width, window.innerWidth - 16));

function clearTimers(): void {
  if (showTimer) clearTimeout(showTimer);
  if (hideTimer) clearTimeout(hideTimer);
  showTimer = null;
  hideTimer = null;
}

function computePosition(): void {
  const el = triggerRef.value;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const vh = window.innerHeight;
  const spaceBelow = vh - rect.bottom - 8;
  const spaceAbove = rect.top - 8;
  const placeAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
  const maxHeight = Math.max(120, Math.min(420, (placeAbove ? spaceAbove : spaceBelow) - 6));
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - popWidth.value - 8));
  pos.value = {
    top: placeAbove ? rect.top - 6 : rect.bottom + 6,
    bottom: vh - rect.top + 6,
    left,
    maxHeight,
    placeAbove,
  };
}

function show(): void {
  if (props.disabled) return;
  computePosition();
  if (!open.value) {
    open.value = true;
    emit('show');
  }
}

function hide(force = false): void {
  if (pinned.value && !force) return;
  clearTimers();
  if (open.value) {
    open.value = false;
    pinned.value = false;
    emit('hide');
  }
}

function onTriggerEnter(): void {
  if (props.disabled) return;
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = null;
  if (open.value) return;
  showTimer = setTimeout(show, props.delay);
}

function onTriggerLeave(): void {
  if (showTimer) clearTimeout(showTimer);
  showTimer = null;
  if (pinned.value) return;
  hideTimer = setTimeout(() => hide(), 160);
}

function onPopEnter(): void {
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = null;
}

function onPopLeave(): void {
  if (!pinned.value) hideTimer = setTimeout(() => hide(), 160);
}

function onTriggerClick(): void {
  if (!props.pinOnClick || props.disabled) return;
  clearTimers();
  if (pinned.value) {
    hide(true);
    return;
  }
  show();
  pinned.value = true;
  void nextTick(() => document.addEventListener('mousedown', onOutside, true));
}

function togglePin(): void {
  pinned.value = !pinned.value;
  if (pinned.value) {
    document.addEventListener('mousedown', onOutside, true);
  } else {
    document.removeEventListener('mousedown', onOutside, true);
  }
}

function onOutside(e: MouseEvent): void {
  const target = e.target as Node;
  if (popRef.value?.contains(target) || triggerRef.value?.contains(target)) return;
  document.removeEventListener('mousedown', onOutside, true);
  hide(true);
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape' && open.value) hide(true);
}

document.addEventListener('keydown', onKey);
onBeforeUnmount(() => {
  clearTimers();
  document.removeEventListener('keydown', onKey);
  document.removeEventListener('mousedown', onOutside, true);
});

defineExpose({ show, hide: () => hide(true), isOpen: () => open.value });
</script>

<template>
  <span
    ref="triggerRef"
    class="inline-flex max-w-full"
    @mouseenter="onTriggerEnter"
    @mouseleave="onTriggerLeave"
    @click="onTriggerClick"
    @focusin="onTriggerEnter"
    @focusout="onTriggerLeave"
  >
    <slot :open="open" :pinned="pinned" />
  </span>
  <Teleport to="body">
    <div
      v-if="open"
      ref="popRef"
      class="vc-hover-popover fixed z-[60] rounded-lg border shadow-2xl flex flex-col overflow-hidden"
      :style="{
        top: pos.placeAbove ? undefined : `${pos.top}px`,
        bottom: pos.placeAbove ? `${pos.bottom}px` : undefined,
        left: `${pos.left}px`,
        width: `${popWidth}px`,
        maxHeight: `${pos.maxHeight}px`,
        backgroundColor: 'var(--vc-bg-elevated)',
        borderColor: pinned ? 'var(--vc-brand-border)' : 'var(--vc-border)',
      }"
      role="dialog"
      data-testid="hover-preview"
      @mouseenter="onPopEnter"
      @mouseleave="onPopLeave"
    >
      <div
        v-if="title || openable || pinned || pinOnClick"
        class="flex items-center gap-1.5 px-2 py-1 border-b shrink-0 text-[11px]"
        :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg-subtle)' }"
      >
        <span class="font-mono truncate font-medium" :style="{ color: 'var(--vc-fg)' }" :title="title">{{ title }}</span>
        <span v-if="subtitle" class="truncate text-[10.5px]" :style="{ color: 'var(--vc-fg-faint)' }">{{ subtitle }}</span>
        <span class="ml-auto" />
        <slot name="actions" />
        <button
          type="button"
          class="p-0.5 rounded vc-hover cursor-pointer opacity-70 hover:opacity-100"
          :title="pinned ? t('preview.unpin') : t('preview.pin')"
          @click="togglePin"
        >
          <component :is="pinned ? PinOff : Pin" class="w-3 h-3" />
        </button>
        <button
          v-if="openable"
          type="button"
          class="p-0.5 rounded vc-hover cursor-pointer opacity-70 hover:opacity-100"
          :title="t('preview.openInEditor')"
          data-testid="hover-preview-open"
          @click="emit('openEditor')"
        >
          <ExternalLink class="w-3 h-3" />
        </button>
        <button
          v-if="pinned"
          type="button"
          class="p-0.5 rounded vc-hover cursor-pointer opacity-70 hover:opacity-100"
          :title="t('common.close')"
          @click="hide(true)"
        >
          <X class="w-3 h-3" />
        </button>
      </div>
      <div class="min-h-0 overflow-auto">
        <slot name="content" />
      </div>
    </div>
  </Teleport>
</template>
