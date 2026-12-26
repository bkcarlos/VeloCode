<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { ChevronLeft, ChevronRight, Loader2, Maximize, Minimize, X } from 'lucide-vue-next';
import { useI18n } from '../i18n';
import type { LightboxImage } from '../utils/images';

/**
 * REQ-10: full-screen image lightbox with wheel zoom, 1:1 toggle, drag-to-pan,
 * left/right navigation across a gallery and file path display.
 */

const { t } = useI18n();

const props = defineProps<{
  images: LightboxImage[];
  startIndex: number;
}>();

const emit = defineEmits<{ close: [] }>();

const index = ref(props.startIndex);
const scale = ref(1);
const fitMode = ref(true);
const offset = ref({ x: 0, y: 0 });
const srcCache = ref<Record<number, string | undefined>>({});
const loading = ref(false);
let dragStart: { x: number; y: number; ox: number; oy: number } | null = null;

const current = computed(() => props.images[index.value]);
const currentSrc = computed(() => current.value?.src ?? srcCache.value[index.value]);

async function ensureLoaded(i: number): Promise<void> {
  const img = props.images[i];
  if (!img || img.src || srcCache.value[i] !== undefined || !img.load) return;
  loading.value = true;
  try {
    srcCache.value = { ...srcCache.value, [i]: await img.load() };
  } finally {
    loading.value = false;
  }
}

watch(
  index,
  (i) => {
    scale.value = 1;
    fitMode.value = true;
    offset.value = { x: 0, y: 0 };
    void ensureLoaded(i);
  },
  { immediate: true },
);

function go(delta: number): void {
  if (props.images.length < 2) return;
  index.value = (index.value + delta + props.images.length) % props.images.length;
}

function onWheel(e: WheelEvent): void {
  e.preventDefault();
  fitMode.value = false;
  const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
  scale.value = Math.max(0.1, Math.min(10, scale.value * factor));
}

function toggleActualSize(): void {
  fitMode.value = !fitMode.value;
  scale.value = 1;
  offset.value = { x: 0, y: 0 };
}

function onPointerDown(e: PointerEvent): void {
  if (fitMode.value && scale.value === 1) return;
  dragStart = { x: e.clientX, y: e.clientY, ox: offset.value.x, oy: offset.value.y };
  (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
}

function onPointerMove(e: PointerEvent): void {
  if (!dragStart) return;
  offset.value = { x: dragStart.ox + e.clientX - dragStart.x, y: dragStart.oy + e.clientY - dragStart.y };
}

function onPointerUp(): void {
  dragStart = null;
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') emit('close');
  else if (e.key === 'ArrowLeft') go(-1);
  else if (e.key === 'ArrowRight') go(1);
}

document.addEventListener('keydown', onKey);
onBeforeUnmount(() => document.removeEventListener('keydown', onKey));
</script>

<template>
  <Teleport to="body">
    <div
      class="fixed inset-0 z-[80] flex flex-col select-none"
      :style="{ backgroundColor: 'rgba(0,0,0,0.86)' }"
      data-testid="lightbox"
      @click.self="emit('close')"
    >
      <div class="flex items-center gap-2 px-3 py-2 text-[11.5px] text-white/90 shrink-0">
        <span class="font-mono truncate" :title="current?.path || current?.name">{{ current?.path || current?.name }}</span>
        <span v-if="current?.width && current?.height" class="font-mono text-white/60 shrink-0">
          {{ current.width }}×{{ current.height }}
        </span>
        <span v-if="images.length > 1" class="text-white/60 shrink-0">{{ index + 1 }} / {{ images.length }}</span>
        <span class="ml-auto" />
        <span class="font-mono text-white/60">{{ Math.round(scale * 100) }}%</span>
        <button
          type="button"
          class="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-white/10 cursor-pointer"
          :title="fitMode ? t('lightbox.actualSize') : t('lightbox.fit')"
          @click="toggleActualSize"
        >
          <component :is="fitMode ? Maximize : Minimize" class="w-3.5 h-3.5" />
          <span>{{ fitMode ? '1:1' : t('lightbox.fit') }}</span>
        </button>
        <button type="button" class="p-1 rounded hover:bg-white/10 cursor-pointer" :title="t('common.close')" @click="emit('close')">
          <X class="w-4 h-4" />
        </button>
      </div>

      <div
        class="relative flex-1 min-h-0 overflow-hidden flex items-center justify-center"
        @wheel="onWheel"
        @click.self="emit('close')"
      >
        <Loader2 v-if="loading && !currentSrc" class="w-6 h-6 animate-spin text-white/70" />
        <img
          v-else-if="currentSrc"
          :src="currentSrc"
          :alt="current?.name"
          draggable="false"
          class="max-w-none"
          :class="fitMode ? 'max-w-full max-h-full object-contain' : ''"
          :style="{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
            cursor: fitMode && scale === 1 ? 'zoom-in' : 'grab',
          }"
          @pointerdown="onPointerDown"
          @pointermove="onPointerMove"
          @pointerup="onPointerUp"
          @dblclick="toggleActualSize"
        />
        <div v-else class="text-white/70 text-xs">{{ t('lightbox.unavailable') }}</div>

        <button
          v-if="images.length > 1"
          type="button"
          class="absolute left-2 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/40 hover:bg-black/60 text-white cursor-pointer"
          @click="go(-1)"
        >
          <ChevronLeft class="w-5 h-5" />
        </button>
        <button
          v-if="images.length > 1"
          type="button"
          class="absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/40 hover:bg-black/60 text-white cursor-pointer"
          @click="go(1)"
        >
          <ChevronRight class="w-5 h-5" />
        </button>
      </div>
    </div>
  </Teleport>
</template>
