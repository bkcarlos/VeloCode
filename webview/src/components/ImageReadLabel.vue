<script setup lang="ts">
import { computed, inject, watch, ref } from 'vue';
import { AlertTriangle, Eye, ImageIcon } from 'lucide-vue-next';
import { formatBytes } from '@shared/images';
import type { ToolCallState } from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';
import HoverPreviewPopover from './HoverPreviewPopover.vue';
import type { LightboxImage } from '../utils/images';

/**
 * REQ-10: image read label `[thumb] read ui-bug.png · 1920×1080` with Vision status, medium hover
 * preview (shared HoverPreviewPopover) and a lightbox gallery across all images in the group.
 */

const { t } = useI18n();

const props = defineProps<{
  tools: ToolCallState[];
}>();

const openLightbox = inject<(images: LightboxImage[], index: number) => void>('vcOpenLightbox', () => {});

const thumbs = ref<Record<string, string | undefined>>({});
const requested = new Set<string>();

const items = computed(() =>
  props.tools
    .filter((tl) => tl.imageMeta)
    .map((tl) => {
      const meta = tl.imageMeta!;
      const name = meta.filePath.replace(/\\/g, '/').split('/').pop() || meta.filePath;
      return { tool: tl, meta, name };
    }),
);

async function loadSrc(tool: ToolCallState): Promise<string | undefined> {
  try {
    const { filePath: path, digest } = tool.imageMeta!;
    const res = await rpc('ide:readImage', { path, digest, toolUseId: tool.toolUseId });
    return res.dataUrl;
  } catch {
    return undefined;
  }
}

watch(items, list => {
  for (const { tool } of list) {
    const id = tool.toolUseId;
    if (requested.has(id)) continue;
    requested.add(id);
    void loadSrc(tool).then(src => { thumbs.value[id] = src; });
  }
}, { immediate: true });

function openInEditor(path: string): void {
  void rpc('ide:openFile', { path }).catch(() => undefined);
}

function lightboxImages(): LightboxImage[] {
  return items.value.map((item) => ({
    src: thumbs.value[item.tool.toolUseId],
    load: () => loadSrc(item.tool),
    name: item.name,
    path: item.meta.filePath,
    width: item.meta.width,
    height: item.meta.height,
  }));
}

function open(idx: number): void {
  openLightbox(lightboxImages(), idx);
}

function statusInfo(status: string): { text: string; color: string; warn: boolean } {
  switch (status) {
    case 'sent':
      return { text: t('image.visionSent'), color: 'var(--vc-success)', warn: false };
    case 'unsupported':
      return { text: t('image.visionUnsupported'), color: 'var(--vc-warn)', warn: true };
    case 'too-large':
      return { text: t('image.tooLarge'), color: 'var(--vc-warn)', warn: true };
    default:
      return { text: t('image.svgText'), color: 'var(--vc-fg-muted)', warn: false };
  }
}
</script>

<template>
  <div class="flex flex-wrap items-center gap-x-3 gap-y-1 px-1.5 py-0.5 text-xs" data-testid="image-read">
    <div v-for="(item, idx) in items" :key="item.tool.toolUseId" class="flex items-center gap-1.5 min-w-0">
      <HoverPreviewPopover
        :title="item.meta.filePath"
        :subtitle="item.meta.width ? `${item.meta.width}×${item.meta.height}` : undefined"
        :pin-on-click="false"
        :width="360"
        openable
        @open-editor="openInEditor(item.meta.filePath)"
      >
        <button
          type="button"
          class="w-7 h-7 rounded border overflow-hidden flex items-center justify-center shrink-0 cursor-zoom-in"
          :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-code-bg)' }"
          :title="t('image.openLightbox')"
          data-testid="image-thumb"
          @click="open(idx)"
        >
          <img v-if="thumbs[item.tool.toolUseId]" :src="thumbs[item.tool.toolUseId]" :alt="item.name" class="w-full h-full object-cover" />
          <ImageIcon v-else class="w-3.5 h-3.5 opacity-60" />
        </button>
        <template #content>
          <div class="p-2 flex items-center justify-center" :style="{ backgroundColor: 'var(--vc-code-bg)' }">
            <img v-if="thumbs[item.tool.toolUseId]" :src="thumbs[item.tool.toolUseId]" :alt="item.name" class="max-w-full max-h-64 object-contain cursor-zoom-in" @click="open(idx)" />
            <span v-else class="text-[11px]" :style="{ color: 'var(--vc-fg-muted)' }">{{ t('lightbox.unavailable') }}</span>
          </div>
        </template>
      </HoverPreviewPopover>
      <span class="font-mono text-[11.5px] truncate">
        <span :style="{ color: 'var(--vc-fg-faint)' }">read </span>
        <span class="font-medium" :style="{ color: 'var(--vc-fg)' }">{{ item.name }}</span>
        <span v-if="item.meta.width" :style="{ color: 'var(--vc-fg-faint)' }"> · {{ item.meta.width }}×{{ item.meta.height }}</span>
        <span :style="{ color: 'var(--vc-fg-faint)' }"> · {{ formatBytes(item.meta.bytes) }}</span>
      </span>
      <span
        class="inline-flex items-center gap-0.5 px-1 rounded text-[9.5px] shrink-0"
        :style="{ color: statusInfo(item.meta.visionStatus).color, backgroundColor: 'var(--vc-bg-subtle)' }"
        :title="statusInfo(item.meta.visionStatus).text"
        data-testid="vision-status"
      >
        <component :is="statusInfo(item.meta.visionStatus).warn ? AlertTriangle : Eye" class="w-2.5 h-2.5" />
        {{ statusInfo(item.meta.visionStatus).text }}
      </span>
    </div>
  </div>
</template>
