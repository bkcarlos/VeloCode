<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import {
  Check,
  Code2,
  Copy,
  Download,
  GitBranch,
  Maximize2,
  Minimize2,
  ZoomIn,
  ZoomOut,
} from 'lucide-vue-next';
import { renderMermaidToSvg } from '@shared/mermaidSvg';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  source: string;
  incomplete?: boolean;
}>();

const viewMode = ref<'diagram' | 'source'>('diagram');
const zoom = ref(1);
const fullscreen = ref(false);
const copied = ref(false);
const diagramWrapRef = ref<HTMLElement | null>(null);

const rendered = computed(() => {
  if (props.incomplete) return { ok: false };
  return renderMermaidToSvg(props.source);
});

async function copySource(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.source);
    copied.value = true;
    setTimeout(() => (copied.value = false), 1400);
  } catch {
    // ignore
  }
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportSvg(): void {
  if (!rendered.value.svg) return;
  downloadBlob(
    new Blob([rendered.value.svg], { type: 'image/svg+xml;charset=utf-8' }),
    'diagram.svg',
  );
}

function exportPng(): void {
  const svgEl = diagramWrapRef.value?.querySelector('svg');
  if (!svgEl) return;
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.style.color = getComputedStyle(svgEl).color || '#e5e7eb';
  const vb = svgEl.viewBox.baseVal;
  const w = Math.max(320, Math.round((vb?.width || 600) * 2));
  const h = Math.max(200, Math.round((vb?.height || 360) * 2));
  const svgStr = new XMLSerializer().serializeToString(clone);
  const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = getComputedStyle(document.body).backgroundColor || '#1e1e1e';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      canvas.toBlob((png) => {
        if (png) downloadBlob(png, 'diagram.png');
      }, 'image/png');
    }
    URL.revokeObjectURL(url);
  };
  img.onerror = () => URL.revokeObjectURL(url);
  img.src = url;
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && fullscreen.value) fullscreen.value = false;
}

onMounted(() => document.addEventListener('keydown', onKeydown));
onUnmounted(() => document.removeEventListener('keydown', onKeydown));
</script>

<template>
  <!-- Streaming Skeleton -->
  <div
    v-if="incomplete"
    class="my-2 rounded-lg border p-3 space-y-2 animate-pulse"
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
  >
    <div class="flex items-center gap-2 text-xs" :style="{ color: 'var(--vc-fg-muted)' }">
      <GitBranch class="w-3.5 h-3.5" />
      <span>{{ t('viz.streamingMermaid') }}</span>
    </div>
    <div class="h-28 rounded" :style="{ backgroundColor: 'var(--vc-bg)' }" />
  </div>

  <!-- Malformed Mermaid Graceful Fallback -->
  <div
    v-else-if="!rendered.ok"
    class="my-2 rounded-lg border overflow-hidden text-xs"
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
  >
    <div
      class="px-2.5 py-1.5 border-b flex items-center justify-between text-[11px]"
      :style="{ borderColor: 'var(--vc-border-subtle)', color: 'var(--vc-fg-muted)' }"
    >
      <span>Mermaid · {{ rendered.error || t('viz.mermaidFallback') }}</span>
      <button
        type="button"
        class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded vc-hover cursor-pointer"
        @click="copySource"
      >
        <Check v-if="copied" class="w-3 h-3" :style="{ color: 'var(--vc-success)' }" />
        <Copy v-else class="w-3 h-3" />
        <span>{{ copied ? t('common.copied') : t('common.copy') }}</span>
      </button>
    </div>
    <pre
      class="p-2.5 text-[11px] font-mono overflow-x-auto max-h-52"
      :style="{ backgroundColor: 'var(--vc-code-bg)' }"
    >{{ source }}</pre>
  </div>

  <!-- Rendered Mermaid Diagram Card -->
  <div
    v-else
    :class="
      fullscreen
        ? 'fixed inset-3 z-50 rounded-xl border shadow-2xl flex flex-col overflow-hidden'
        : 'my-2 rounded-lg border overflow-hidden'
    "
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
  >
    <div
      class="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b text-[11px]"
      :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg)' }"
    >
      <div class="flex items-center gap-1.5">
        <GitBranch class="w-3.5 h-3.5" :style="{ color: 'var(--vc-brand)' }" />
        <span class="font-medium">Mermaid · {{ rendered.diagramType }}</span>
      </div>

      <div class="flex items-center gap-1">
        <div
          class="inline-flex items-center rounded p-0.5 gap-0.5"
          :style="{ backgroundColor: 'var(--vc-bg-elevated)' }"
        >
          <button
            type="button"
            class="px-1.5 py-0.5 rounded text-[10.5px] cursor-pointer"
            :style="
              viewMode === 'diagram'
                ? { backgroundColor: 'var(--vc-bg-selected)', color: 'var(--vc-fg)' }
                : { color: 'var(--vc-fg-muted)' }
            "
            @click="viewMode = 'diagram'"
          >
            {{ t('viz.viewDiagram') }}
          </button>
          <button
            type="button"
            class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10.5px] cursor-pointer"
            :style="
              viewMode === 'source'
                ? { backgroundColor: 'var(--vc-bg-selected)', color: 'var(--vc-fg)' }
                : { color: 'var(--vc-fg-muted)' }
            "
            @click="viewMode = 'source'"
          >
            <Code2 class="w-3 h-3" />
            <span>{{ t('viz.viewSource') }}</span>
          </button>
        </div>

        <template v-if="viewMode === 'diagram'">
          <button
            type="button"
            class="p-1 rounded vc-hover cursor-pointer"
            @click="zoom = Math.max(0.5, +(zoom - 0.2).toFixed(1))"
          >
            <ZoomOut class="w-3 h-3" />
          </button>
          <span class="font-mono text-[10px] opacity-70 w-8 text-center">{{ Math.round(zoom * 100) }}%</span>
          <button
            type="button"
            class="p-1 rounded vc-hover cursor-pointer"
            @click="zoom = Math.min(2.2, +(zoom + 0.2).toFixed(1))"
          >
            <ZoomIn class="w-3 h-3" />
          </button>
          <button
            type="button"
            class="px-1 py-0.5 rounded vc-hover cursor-pointer text-[10px]"
            :title="t('viz.exportSvg')"
            @click="exportSvg"
          >
            SVG
          </button>
          <button
            type="button"
            class="inline-flex items-center gap-0.5 px-1 py-0.5 rounded vc-hover cursor-pointer text-[10px]"
            :title="t('viz.exportPng')"
            @click="exportPng"
          >
            <Download class="w-3 h-3" />
            <span>PNG</span>
          </button>
        </template>

        <button
          type="button"
          class="p-1 rounded vc-hover cursor-pointer"
          :title="fullscreen ? t('diff.exitFullscreen') : t('diff.fullscreen')"
          @click="fullscreen = !fullscreen"
        >
          <Minimize2 v-if="fullscreen" class="w-3 h-3" />
          <Maximize2 v-else class="w-3 h-3" />
        </button>
      </div>
    </div>

    <div
      v-if="viewMode === 'diagram'"
      ref="diagramWrapRef"
      class="p-3 overflow-auto flex-1 flex justify-center items-start"
      :style="{ color: 'var(--vc-fg)' }"
    >
      <div
        :style="{
          transform: `scale(${zoom})`,
          transformOrigin: 'top center',
          width: '100%',
          display: 'flex',
          justifyContent: 'center',
        }"
        v-html="rendered.svg"
      />
    </div>

    <div v-else class="relative">
      <button
        type="button"
        class="absolute right-2 top-2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] vc-hover cursor-pointer"
        :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
        @click="copySource"
      >
        <Check v-if="copied" class="w-3 h-3" :style="{ color: 'var(--vc-success)' }" />
        <Copy v-else class="w-3 h-3" />
        <span>{{ copied ? t('common.copied') : t('common.copy') }}</span>
      </button>
      <pre
        class="p-2.5 text-[11px] font-mono overflow-auto max-h-72"
        :style="{ backgroundColor: 'var(--vc-code-bg)' }"
      >{{ source }}</pre>
    </div>
  </div>
</template>
