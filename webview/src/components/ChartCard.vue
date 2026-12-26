<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  ArrowUpDown,
  BarChart3,
  Check,
  Code2,
  Copy,
  Download,
  Maximize2,
  Minimize2,
  Table2,
  X,
} from 'lucide-vue-next';
import {
  getNumericColumns,
  inferChartSpec,
  parseDeclarativeChartJson,
  type ChartKind,
  type ChartSpec,
  type TabularDataset,
} from '@shared/visualization';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  /** Raw JSON config when coming from ```chart / ```echarts / ```vega-lite */
  rawJson?: string;
  /** Pre-parsed dataset when visualized from a Markdown table or JSON/CSV block */
  dataset?: TabularDataset;
  title?: string;
  incomplete?: boolean;
  dismissible?: boolean;
}>();

const emit = defineEmits<{
  close: [];
}>();

const PALETTE = [
  '#4f8ff7',
  '#34d399',
  '#f59e0b',
  '#a78bfa',
  '#f472b6',
  '#38bdf8',
  '#fb7185',
  '#4ade80',
];

const parsedResult = computed<{ spec: ChartSpec | null; error?: string }>(() => {
  if (props.incomplete) return { spec: null };
  if (props.rawJson !== undefined) {
    return parseDeclarativeChartJson(props.rawJson);
  }
  if (props.dataset) {
    const spec = inferChartSpec(props.dataset, props.title);
    return spec ? { spec } : { spec: null, error: t('viz.noNumericData') };
  }
  return { spec: null, error: t('viz.noNumericData') };
});

const viewMode = ref<'chart' | 'table' | 'source'>('chart');
const chartType = ref<ChartKind>('bar');
const xField = ref('');
const yFields = ref<string[]>([]);
const fullscreen = ref(false);
const copied = ref(false);
const sortCol = ref<string | null>(null);
const sortAsc = ref(true);
const hoverTip = ref<{ x: number; y: number; text: string } | null>(null);
const svgRef = ref<SVGSVGElement | null>(null);

watch(
  () => parsedResult.value.spec,
  (spec) => {
    if (!spec) return;
    chartType.value = spec.type;
    xField.value = spec.xField;
    yFields.value = [...spec.yFields];
  },
  { immediate: true },
);

const activeSpec = computed<ChartSpec | null>(() => {
  const base = parsedResult.value.spec;
  if (!base) return null;
  return {
    ...base,
    type: chartType.value,
    xField: xField.value || base.xField,
    yFields: yFields.value.length > 0 ? yFields.value : base.yFields,
  };
});

const numericColumns = computed(() => {
  const spec = activeSpec.value;
  if (!spec) return [];
  return getNumericColumns({ columns: spec.columns, rows: spec.data });
});

const sourceJsonText = computed(() => {
  if (!activeSpec.value) return props.rawJson ?? '';
  return JSON.stringify(
    {
      type: activeSpec.value.type,
      ...(activeSpec.value.title ? { title: activeSpec.value.title } : {}),
      xField: activeSpec.value.xField,
      yFields: activeSpec.value.yFields,
      data: activeSpec.value.data,
    },
    null,
    2,
  );
});

const sortedRows = computed(() => {
  const spec = activeSpec.value;
  if (!spec) return [];
  const rows = [...spec.data];
  if (!sortCol.value) return rows;
  const col = sortCol.value;
  const dir = sortAsc.value ? 1 : -1;
  return rows.sort((a, b) => {
    const va = a[col];
    const vb = b[col];
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
    return String(va ?? '').localeCompare(String(vb ?? '')) * dir;
  });
});

function toggleSort(col: string): void {
  if (sortCol.value === col) {
    sortAsc.value = !sortAsc.value;
  } else {
    sortCol.value = col;
    sortAsc.value = true;
  }
}

function toggleYField(col: string): void {
  const cur = new Set(yFields.value);
  if (cur.has(col)) {
    if (cur.size > 1) cur.delete(col);
  } else {
    cur.add(col);
  }
  yFields.value = Array.from(cur);
}

// ---------------------------------------------------------------------------
// Chart Geometry Computation (Pure Declarative SVG)
// ---------------------------------------------------------------------------

const VB_W = 560;
const VB_H = 260;
const PAD = { top: 22, right: 18, bottom: 44, left: 50 };
const PLOT_W = VB_W - PAD.left - PAD.right;
const PLOT_H = VB_H - PAD.top - PAD.bottom;

function numVal(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function formatAxisNum(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(1);
}

const yBounds = computed(() => {
  const spec = activeSpec.value;
  if (!spec) return { min: 0, max: 10, ticks: [0, 5, 10] };
  let min = 0;
  let max = -Infinity;
  for (const row of spec.data) {
    for (const yf of spec.yFields) {
      const v = numVal(row[yf]);
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  if (!Number.isFinite(max) || max === min) max = min + 10;
  const span = max - min;
  const paddedMax = max + span * 0.08;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => min + (paddedMax - min) * t);
  return { min, max: paddedMax, ticks };
});

function yToPx(val: number): number {
  const { min, max } = yBounds.value;
  const frac = (val - min) / Math.max(1e-9, max - min);
  return PAD.top + PLOT_H * (1 - frac);
}

const scatterXBounds = computed(() => {
  const spec = activeSpec.value;
  if (!spec) return { min: 0, max: 10 };
  const vals = spec.data.map((r, i) => (typeof r[spec.xField] === 'number' ? (r[spec.xField] as number) : i));
  let min = Math.min(...vals);
  let max = Math.max(...vals);
  if (min === max) max = min + 1;
  return { min, max };
});

function xCategoryCenter(idx: number, total: number): number {
  const step = PLOT_W / Math.max(1, total);
  return PAD.left + step * idx + step / 2;
}

function xScatterPx(row: Record<string, string | number | null>, idx: number): number {
  const spec = activeSpec.value!;
  const raw = typeof row[spec.xField] === 'number' ? (row[spec.xField] as number) : idx;
  const { min, max } = scatterXBounds.value;
  return PAD.left + ((raw - min) / Math.max(1e-9, max - min)) * PLOT_W;
}

const barGroups = computed(() => {
  const spec = activeSpec.value;
  if (!spec || spec.type !== 'bar') return [];
  const rows = spec.data.slice(0, 60);
  const groupW = PLOT_W / Math.max(1, rows.length);
  const seriesCount = Math.max(1, spec.yFields.length);
  const innerW = Math.min(groupW * 0.76, 48 * seriesCount);
  const barW = Math.max(4, innerW / seriesCount - 2);
  const baseY = yToPx(Math.max(yBounds.value.min, 0));

  return rows.map((row, idx) => {
    const cx = xCategoryCenter(idx, rows.length);
    const startX = cx - innerW / 2;
    const bars = spec.yFields.map((yf, sIdx) => {
      const val = numVal(row[yf]);
      const py = yToPx(val);
      const y = Math.min(py, baseY);
      const h = Math.max(1, Math.abs(baseY - py));
      return {
        series: yf,
        val,
        x: startX + sIdx * (barW + 2),
        y,
        w: barW,
        h,
        color: PALETTE[sIdx % PALETTE.length],
        label: String(row[spec.xField] ?? ''),
      };
    });
    return { cx, label: String(row[spec.xField] ?? ''), bars };
  });
});

const lineSeries = computed(() => {
  const spec = activeSpec.value;
  if (!spec || (spec.type !== 'line' && spec.type !== 'area')) return [];
  const rows = spec.data.slice(0, 100);
  const baseY = yToPx(Math.max(yBounds.value.min, 0));

  return spec.yFields.map((yf, sIdx) => {
    const color = PALETTE[sIdx % PALETTE.length];
    const pts = rows.map((row, idx) => ({
      x: xCategoryCenter(idx, rows.length),
      y: yToPx(numVal(row[yf])),
      val: numVal(row[yf]),
      label: String(row[spec.xField] ?? ''),
    }));
    const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    const areaPath =
      pts.length > 0
        ? `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`
        : '';
    return { series: yf, color, pts, linePath, areaPath };
  });
});

const scatterSeries = computed(() => {
  const spec = activeSpec.value;
  if (!spec || spec.type !== 'scatter') return [];
  const rows = spec.data.slice(0, 150);
  return spec.yFields.map((yf, sIdx) => ({
    series: yf,
    color: PALETTE[sIdx % PALETTE.length],
    pts: rows.map((row, idx) => ({
      x: xScatterPx(row, idx),
      y: yToPx(numVal(row[yf])),
      val: numVal(row[yf]),
      xVal: String(row[spec.xField] ?? idx),
    })),
  }));
});

const pieSlices = computed(() => {
  const spec = activeSpec.value;
  if (!spec || spec.type !== 'pie') return [];
  const yf = spec.yFields[0];
  if (!yf) return [];
  const items = spec.data
    .slice(0, 16)
    .map((row) => ({ label: String(row[spec.xField] ?? ''), val: Math.max(0, numVal(row[yf])) }))
    .filter((i) => i.val > 0);
  const total = items.reduce((sum, i) => sum + i.val, 0);
  if (total <= 0) return [];

  const cx = 155;
  const cy = 128;
  const r = 92;
  let angle = -Math.PI / 2;

  return items.map((item, idx) => {
    const frac = item.val / total;
    const sweep = frac * Math.PI * 2;
    const endAngle = angle + sweep;
    const x1 = cx + r * Math.cos(angle);
    const y1 = cy + r * Math.sin(angle);
    const x2 = cx + r * Math.cos(endAngle);
    const y2 = cy + r * Math.sin(endAngle);
    const largeArc = sweep > Math.PI ? 1 : 0;
    const d =
      items.length === 1
        ? `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.01} ${cy - r} Z`
        : `M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`;
    const color = PALETTE[idx % PALETTE.length];
    angle = endAngle;
    return {
      label: item.label,
      val: item.val,
      pct: (frac * 100).toFixed(1),
      d,
      color,
    };
  });
});

function showTip(x: number, y: number, text: string): void {
  hoverTip.value = { x, y, text };
}

function hideTip(): void {
  hoverTip.value = null;
}

async function copySource(): Promise<void> {
  try {
    await navigator.clipboard.writeText(sourceJsonText.value);
    copied.value = true;
    setTimeout(() => (copied.value = false), 1400);
  } catch {
    // ignore
  }
}

function serializeSvg(): string | null {
  const el = svgRef.value;
  if (!el) return null;
  const clone = el.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  // Bake computed text color for standalone SVG/PNG export
  const computedColor = getComputedStyle(el).color || '#e5e7eb';
  clone.style.color = computedColor;
  return new XMLSerializer().serializeToString(clone);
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
  const svgStr = serializeSvg();
  if (!svgStr) return;
  downloadBlob(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }), 'velocart.svg');
}

function exportPng(): void {
  const svgStr = serializeSvg();
  if (!svgStr) return;
  const img = new Image();
  const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  img.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = VB_W * 2;
    canvas.height = VB_H * 2;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = getComputedStyle(document.body).backgroundColor || '#1e1e1e';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((png) => {
        if (png) downloadBlob(png, 'velochart.png');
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

const chartTypes: Array<{ value: ChartKind; label: string }> = [
  { value: 'bar', label: 'Bar' },
  { value: 'line', label: 'Line' },
  { value: 'area', label: 'Area' },
  { value: 'pie', label: 'Pie' },
  { value: 'scatter', label: 'Scatter' },
];
</script>

<template>
  <!-- Streaming Skeleton while JSON block is still incomplete -->
  <div
    v-if="incomplete"
    class="my-2 rounded-lg border p-3 space-y-2 animate-pulse"
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
  >
    <div class="flex items-center gap-2 text-xs" :style="{ color: 'var(--vc-fg-muted)' }">
      <BarChart3 class="w-3.5 h-3.5" />
      <span>{{ t('viz.streamingChart') }}</span>
    </div>
    <div class="h-32 rounded" :style="{ backgroundColor: 'var(--vc-bg)' }" />
  </div>

  <!-- Malformed Schema Graceful Fallback -->
  <div
    v-else-if="!activeSpec"
    class="my-2 rounded-lg border overflow-hidden text-xs"
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
  >
    <div
      class="px-2.5 py-1.5 border-b flex items-center justify-between text-[11px]"
      :style="{ borderColor: 'var(--vc-border-subtle)', color: 'var(--vc-warn)' }"
    >
      <span>{{ t('viz.chartFallback', { error: parsedResult.error || '' }) }}</span>
    </div>
    <pre
      v-if="rawJson"
      class="p-2.5 text-[11px] font-mono overflow-x-auto max-h-48"
      :style="{ backgroundColor: 'var(--vc-code-bg)' }"
    >{{ rawJson }}</pre>
  </div>

  <!-- Interactive Declarative Chart Card (REQ-12) -->
  <div
    v-else
    :class="
      fullscreen
        ? 'fixed inset-3 z-50 rounded-xl border shadow-2xl flex flex-col overflow-hidden'
        : 'my-2 rounded-lg border overflow-hidden'
    "
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
  >
    <!-- Top Header & 3-View Switcher -->
    <div
      class="flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5 border-b text-[11px]"
      :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg)' }"
    >
      <div class="flex items-center gap-1.5 min-w-0">
        <BarChart3 class="w-3.5 h-3.5 shrink-0" :style="{ color: 'var(--vc-brand)' }" />
        <span class="font-medium truncate">{{ activeSpec.title || t('viz.chartTitle') }}</span>
      </div>

      <div class="flex items-center gap-1 shrink-0">
        <!-- 3-View Tabs: Chart / Table / JSON -->
        <div
          class="inline-flex items-center rounded p-0.5 gap-0.5"
          :style="{ backgroundColor: 'var(--vc-bg-elevated)' }"
        >
          <button
            type="button"
            class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] cursor-pointer"
            :style="
              viewMode === 'chart'
                ? { backgroundColor: 'var(--vc-bg-selected)', color: 'var(--vc-fg)' }
                : { color: 'var(--vc-fg-muted)' }
            "
            @click="viewMode = 'chart'"
          >
            <BarChart3 class="w-3 h-3" />
            <span>{{ t('viz.viewChart') }}</span>
          </button>
          <button
            type="button"
            class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] cursor-pointer"
            :style="
              viewMode === 'table'
                ? { backgroundColor: 'var(--vc-bg-selected)', color: 'var(--vc-fg)' }
                : { color: 'var(--vc-fg-muted)' }
            "
            @click="viewMode = 'table'"
          >
            <Table2 class="w-3 h-3" />
            <span>{{ t('viz.viewTable') }}</span>
          </button>
          <button
            type="button"
            class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] cursor-pointer"
            :style="
              viewMode === 'source'
                ? { backgroundColor: 'var(--vc-bg-selected)', color: 'var(--vc-fg)' }
                : { color: 'var(--vc-fg-muted)' }
            "
            @click="viewMode = 'source'"
          >
            <Code2 class="w-3 h-3" />
            <span>JSON</span>
          </button>
        </div>

        <button
          v-if="viewMode === 'chart'"
          type="button"
          class="px-1.5 py-0.5 rounded vc-hover cursor-pointer text-[10px]"
          :title="t('viz.exportSvg')"
          @click="exportSvg"
        >
          SVG
        </button>
        <button
          v-if="viewMode === 'chart'"
          type="button"
          class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded vc-hover cursor-pointer text-[10px]"
          :title="t('viz.exportPng')"
          @click="exportPng"
        >
          <Download class="w-3 h-3" />
          <span>PNG</span>
        </button>
        <button
          type="button"
          class="p-1 rounded vc-hover cursor-pointer"
          :title="fullscreen ? t('diff.exitFullscreen') : t('diff.fullscreen')"
          @click="fullscreen = !fullscreen"
        >
          <Minimize2 v-if="fullscreen" class="w-3 h-3" />
          <Maximize2 v-else class="w-3 h-3" />
        </button>
        <button
          v-if="dismissible"
          type="button"
          class="p-1 rounded vc-hover cursor-pointer"
          :title="t('common.close')"
          @click="emit('close')"
        >
          <X class="w-3 h-3" />
        </button>
      </div>
    </div>

    <!-- Zero-LLM Interactive Axis & Chart Type Toolbar -->
    <div
      v-if="viewMode === 'chart'"
      class="flex flex-wrap items-center gap-2 px-2.5 py-1.5 border-b text-[10.5px]"
      :style="{ borderColor: 'var(--vc-border-subtle)', color: 'var(--vc-fg-muted)' }"
    >
      <div class="inline-flex items-center gap-0.5">
        <button
          v-for="ct in chartTypes"
          :key="ct.value"
          type="button"
          class="px-1.5 py-0.5 rounded cursor-pointer vc-hover"
          :style="
            chartType === ct.value
              ? { backgroundColor: 'var(--vc-brand-soft)', color: 'var(--vc-brand)', fontWeight: '600' }
              : {}
          "
          @click="chartType = ct.value"
        >
          {{ ct.label }}
        </button>
      </div>

      <label class="inline-flex items-center gap-1">
        <span>X:</span>
        <select
          v-model="xField"
          class="px-1 py-0.5 rounded border text-[10.5px] outline-none"
          :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)', color: 'var(--vc-fg)' }"
        >
          <option v-for="col in activeSpec.columns" :key="col" :value="col">{{ col }}</option>
        </select>
      </label>

      <div v-if="numericColumns.length > 0" class="inline-flex flex-wrap items-center gap-1">
        <span>Y:</span>
        <button
          v-for="(col, idx) in numericColumns"
          :key="col"
          type="button"
          class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer"
          :style="
            yFields.includes(col)
              ? { borderColor: 'var(--vc-brand-border)', backgroundColor: 'var(--vc-brand-soft)', color: 'var(--vc-fg)' }
              : { borderColor: 'var(--vc-border-subtle)', opacity: 0.55 }
          "
          @click="toggleYField(col)"
        >
          <span class="w-2 h-2 rounded-full" :style="{ backgroundColor: PALETTE[idx % PALETTE.length] }" />
          <span>{{ col }}</span>
        </button>
      </div>
    </div>

    <!-- Body: View 1 - Interactive SVG Chart -->
    <div
      v-if="viewMode === 'chart'"
      class="relative p-2.5 flex-1 flex flex-col justify-center overflow-x-auto"
    >
      <svg
        ref="svgRef"
        :viewBox="`0 0 ${VB_W} ${VB_H}`"
        class="w-full h-auto select-none"
        :style="{ maxHeight: fullscreen ? '75vh' : '280px', color: 'var(--vc-fg)' }"
        @mouseleave="hideTip"
      >
        <!-- Cartesian Axes & Grid for Bar / Line / Area / Scatter -->
        <template v-if="activeSpec.type !== 'pie'">
          <g v-for="(tick, idx) in yBounds.ticks" :key="idx">
            <line
              :x1="PAD.left"
              :y1="yToPx(tick)"
              :x2="VB_W - PAD.right"
              :y2="yToPx(tick)"
              stroke="currentColor"
              stroke-opacity="0.12"
              stroke-dasharray="3 3"
            />
            <text
              :x="PAD.left - 6"
              :y="yToPx(tick) + 3.5"
              text-anchor="end"
              font-size="9.5"
              fill="currentColor"
              fill-opacity="0.6"
            >
              {{ formatAxisNum(tick) }}
            </text>
          </g>

          <line
            :x1="PAD.left"
            :y1="PAD.top + PLOT_H"
            :x2="VB_W - PAD.right"
            :y2="PAD.top + PLOT_H"
            stroke="currentColor"
            stroke-opacity="0.28"
          />

          <!-- BAR CHART -->
          <template v-if="activeSpec.type === 'bar'">
            <g v-for="(grp, gIdx) in barGroups" :key="gIdx">
              <rect
                v-for="(bar, bIdx) in grp.bars"
                :key="bIdx"
                :x="bar.x"
                :y="bar.y"
                :width="bar.w"
                :height="bar.h"
                rx="2"
                :fill="bar.color"
                class="cursor-pointer transition-opacity hover:opacity-80"
                @mouseenter="showTip(bar.x + bar.w / 2, bar.y, `${bar.label} · ${bar.series}: ${bar.val}`)"
              />
              <text
                v-if="barGroups.length <= 16 || gIdx % Math.ceil(barGroups.length / 10) === 0"
                :x="grp.cx"
                :y="PAD.top + PLOT_H + 16"
                text-anchor="middle"
                font-size="9.5"
                fill="currentColor"
                fill-opacity="0.7"
              >
                {{ grp.label.length > 10 ? `${grp.label.slice(0, 9)}…` : grp.label }}
              </text>
            </g>
          </template>

          <!-- LINE & AREA CHARTS -->
          <template v-else-if="activeSpec.type === 'line' || activeSpec.type === 'area'">
            <g v-for="s in lineSeries" :key="s.series">
              <path
                v-if="activeSpec.type === 'area'"
                :d="s.areaPath"
                :fill="s.color"
                fill-opacity="0.18"
              />
              <path :d="s.linePath" fill="none" :stroke="s.color" stroke-width="2" />
              <circle
                v-for="(pt, pIdx) in s.pts"
                :key="pIdx"
                :cx="pt.x"
                :cy="pt.y"
                r="3.5"
                :fill="s.color"
                stroke="var(--vc-bg-elevated, #1e1e1e)"
                stroke-width="1.2"
                class="cursor-pointer"
                @mouseenter="showTip(pt.x, pt.y, `${pt.label} · ${s.series}: ${pt.val}`)"
              />
            </g>
            <g v-if="lineSeries[0]">
              <text
                v-for="(pt, idx) in lineSeries[0].pts"
                v-show="lineSeries[0].pts.length <= 14 || idx % Math.ceil(lineSeries[0].pts.length / 10) === 0"
                :key="idx"
                :x="pt.x"
                :y="PAD.top + PLOT_H + 16"
                text-anchor="middle"
                font-size="9.5"
                fill="currentColor"
                fill-opacity="0.7"
              >
                {{ pt.label.length > 10 ? `${pt.label.slice(0, 9)}…` : pt.label }}
              </text>
            </g>
          </template>

          <!-- SCATTER CHART -->
          <template v-else-if="activeSpec.type === 'scatter'">
            <g v-for="s in scatterSeries" :key="s.series">
              <circle
                v-for="(pt, pIdx) in s.pts"
                :key="pIdx"
                :cx="pt.x"
                :cy="pt.y"
                r="4"
                :fill="s.color"
                fill-opacity="0.85"
                class="cursor-pointer"
                @mouseenter="showTip(pt.x, pt.y, `${activeSpec.xField}=${pt.xVal}, ${s.series}=${pt.val}`)"
              />
            </g>
          </template>
        </template>

        <!-- PIE CHART -->
        <template v-else>
          <g>
            <path
              v-for="(sl, idx) in pieSlices"
              :key="idx"
              :d="sl.d"
              :fill="sl.color"
              stroke="var(--vc-bg-elevated, #1e1e1e)"
              stroke-width="1.5"
              class="cursor-pointer transition-opacity hover:opacity-85"
              @mouseenter="showTip(155, 42, `${sl.label}: ${sl.val} (${sl.pct}%)`)"
            />
          </g>
          <g v-for="(sl, idx) in pieSlices.slice(0, 9)" :key="`leg_${idx}`">
            <rect x="285" :y="34 + idx * 22" width="10" height="10" rx="2" :fill="sl.color" />
            <text x="302" :y="43 + idx * 22" font-size="10.5" fill="currentColor">
              {{ sl.label.slice(0, 22) }} ({{ sl.pct }}%)
            </text>
          </g>
        </template>

        <!-- Hover Tooltip Pill -->
        <g v-if="hoverTip" class="pointer-events-none">
          <rect
            :x="Math.max(6, Math.min(VB_W - 210, hoverTip.x - 95))"
            :y="Math.max(4, hoverTip.y - 26)"
            width="196"
            height="20"
            rx="4"
            fill="var(--vc-bg, #111)"
            stroke="var(--vc-brand, #4f8ff7)"
            stroke-width="1"
          />
          <text
            :x="Math.max(6, Math.min(VB_W - 210, hoverTip.x - 95)) + 98"
            :y="Math.max(4, hoverTip.y - 26) + 13.5"
            text-anchor="middle"
            font-size="9.5"
            fill="currentColor"
          >
            {{ hoverTip.text.slice(0, 32) }}
          </text>
        </g>
      </svg>
    </div>

    <!-- Body: View 2 - Sortable Raw Table -->
    <div v-else-if="viewMode === 'table'" class="overflow-auto max-h-72 text-[11px]">
      <table class="w-full border-collapse">
        <thead>
          <tr :style="{ backgroundColor: 'var(--vc-bg)' }">
            <th
              v-for="col in activeSpec.columns"
              :key="col"
              class="text-left px-2.5 py-1.5 border-b font-medium cursor-pointer select-none whitespace-nowrap"
              :style="{ borderColor: 'var(--vc-border-subtle)' }"
              @click="toggleSort(col)"
            >
              <span class="inline-flex items-center gap-1">
                <span>{{ col }}</span>
                <ArrowUpDown class="w-2.5 h-2.5 opacity-55" />
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(row, rIdx) in sortedRows"
            :key="rIdx"
            class="vc-hover"
          >
            <td
              v-for="col in activeSpec.columns"
              :key="col"
              class="px-2.5 py-1 border-b font-mono"
              :style="{ borderColor: 'var(--vc-border-subtle)' }"
            >
              {{ row[col] ?? '' }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Body: View 3 - JSON Config Source -->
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
      >{{ sourceJsonText }}</pre>
    </div>
  </div>
</template>
