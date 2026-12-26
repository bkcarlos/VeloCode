<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { Check, ChevronsUp, ChevronsDown, MessageSquarePlus, RotateCcw, X } from 'lucide-vue-next';
import type { DiffOp } from '@shared/diff';
import type { DiffHunkView, DiffReviewAction, FileDiffDetail } from '@shared/types';
import { useI18n } from '../i18n';
import { highlightLine, languageFromPath } from '../utils/highlight';

const { t } = useI18n();

const props = defineProps<{
  detail: FileDiffDetail;
  viewMode: 'unified' | 'split';
  busy?: boolean;
}>();

const emit = defineEmits<{
  review: [action: DiffReviewAction, hunkIds?: number[]];
  ask: [selectedText: string];
}>();

const EXPAND_STEP = 10;
const LINE_HEIGHT = 17;
const CONTROL_HEIGHT = 26;

const lang = computed(() => languageFromPath(props.detail.relativePath));
const expandedLines = reactive<Record<string, number>>({});
const scrollTop = ref(0);
const viewport = ref(420);
const containerRef = ref<HTMLElement | null>(null);
const askPos = ref<{ top: number; left: number; text: string } | null>(null);

watch(
  () => props.detail.changeId,
  () => {
    for (const k of Object.keys(expandedLines)) delete expandedLines[k];
    const parent = containerRef.value?.parentElement;
    if (parent) parent.scrollTop = 0;
    scrollTop.value = 0;
    askPos.value = null;
  },
);

const readOnly = computed(() => props.detail.reviewStatus === 'outdated' || Boolean(props.busy));

interface LineCell {
  no?: number;
  text: string;
  kind: 'ctx' | 'add' | 'del' | 'empty';
}

type Row =
  | { type: 'expand'; key: string; gapKey: string; remaining: number; direction: 'up' | 'down' }
  | { type: 'header'; key: string; hunk: DiffHunkView }
  | {
      type: 'line';
      key: string;
      kind: 'ctx' | 'add' | 'del';
      oldNo?: number;
      newNo?: number;
      text: string;
      state?: DiffHunkView['state'];
    }
  | { type: 'pair'; key: string; left: LineCell; right: LineCell; state?: DiffHunkView['state'] };

function firstWith(lines: DiffOp[], field: 'oldLine' | 'newLine'): number | undefined {
  for (const l of lines) if (l[field] !== undefined) return l[field];
  return undefined;
}
function lastWith(lines: DiffOp[], field: 'oldLine' | 'newLine'): number | undefined {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i][field] !== undefined) return lines[i][field];
  return undefined;
}

function contextRows(fromNew: number, toNew: number, delta: number, keyPrefix: string): Row[] {
  const src = props.detail.newContentLines;
  if (!src) return [];
  const rows: Row[] = [];
  for (let n = fromNew; n <= toNew; n++) {
    const text = src[n - 1] ?? '';
    if (props.viewMode === 'split') {
      rows.push({
        type: 'pair',
        key: `${keyPrefix}:${n}`,
        left: { no: n + delta, text, kind: 'ctx' },
        right: { no: n, text, kind: 'ctx' },
      });
    } else {
      rows.push({ type: 'line', key: `${keyPrefix}:${n}`, kind: 'ctx', oldNo: n + delta, newNo: n, text });
    }
  }
  return rows;
}

function hunkLineRows(hunk: DiffHunkView): Row[] {
  const rows: Row[] = [];
  if (props.viewMode === 'unified') {
    hunk.lines.forEach((op, idx) => {
      rows.push({
        type: 'line',
        key: `h${hunk.id}:${idx}`,
        kind: op.kind,
        oldNo: op.oldLine,
        newNo: op.newLine,
        text: op.text,
        state: hunk.state,
      });
    });
    return rows;
  }
  // Split view: pair consecutive deletion runs with following addition runs
  let i = 0;
  const ops = hunk.lines;
  while (i < ops.length) {
    const op = ops[i];
    if (op.kind === 'ctx') {
      const text = op.text;
      rows.push({
        type: 'pair',
        key: `h${hunk.id}:${i}`,
        left: { no: op.oldLine, text, kind: 'ctx' },
        right: { no: op.newLine, text, kind: 'ctx' },
        state: hunk.state,
      });
      i++;
      continue;
    }
    const dels: DiffOp[] = [];
    const adds: DiffOp[] = [];
    while (i < ops.length && ops[i].kind === 'del') dels.push(ops[i++]);
    while (i < ops.length && ops[i].kind === 'add') adds.push(ops[i++]);
    const n = Math.max(dels.length, adds.length);
    for (let j = 0; j < n; j++) {
      const d = dels[j];
      const a = adds[j];
      rows.push({
        type: 'pair',
        key: `h${hunk.id}:p${i}:${j}`,
        left: d
          ? { no: d.oldLine, text: d.text, kind: 'del' }
          : { text: '', kind: 'empty' },
        right: a
          ? { no: a.newLine, text: a.text, kind: 'add' }
          : { text: '', kind: 'empty' },
        state: hunk.state,
      });
    }
  }
  return rows;
}

const rowsInfo = computed(() => {
  const rows: Row[] = [];
  const hunks = props.detail.hunks;
  const totalNew = props.detail.newContentLines?.length ?? 0;
  const canExpand = Boolean(props.detail.newContentLines);
  let prevLastNew = 0;
  for (const hunk of hunks) {
    const firstNew = firstWith(hunk.lines, 'newLine') ?? hunk.newStart;
    const firstOld = firstWith(hunk.lines, 'oldLine') ?? hunk.oldStart;
    const ctxOp = hunk.lines.find((l) => l.kind === 'ctx');
    const delta =
      ctxOp && ctxOp.oldLine !== undefined && ctxOp.newLine !== undefined
        ? ctxOp.oldLine - ctxOp.newLine
        : firstOld - firstNew;

    const gapStart = prevLastNew + 1;
    const gapEnd = firstNew - 1;
    const gapKey = `g${hunk.id}`;
    if (canExpand && gapEnd >= gapStart) {
      const gapSize = gapEnd - gapStart + 1;
      const revealed = Math.min(gapSize, expandedLines[gapKey] ?? 0);
      const downKey = `down:${gapKey}`;
      const below = Math.min(gapSize - revealed, expandedLines[downKey] ?? 0);
      const remaining = gapSize - revealed - below;
      if (below > 0) rows.push(...contextRows(gapStart, gapStart + below - 1, delta, gapKey));
      if (remaining > 0) {
        if (hunk !== hunks[0]) {
          rows.push({ type: 'expand', key: downKey, gapKey: downKey, remaining, direction: 'down' });
        }
        rows.push({ type: 'expand', key: `x${gapKey}`, gapKey, remaining, direction: 'up' });
      }
      if (revealed > 0) {
        rows.push(...contextRows(gapEnd - revealed + 1, gapEnd, delta, gapKey));
      }
    }

    rows.push({ type: 'header', key: `hdr${hunk.id}`, hunk });
    const lineRows = hunkLineRows(hunk);
    for (const row of lineRows) rows.push(row);
    prevLastNew = lastWith(hunk.lines, 'newLine') ?? prevLastNew;
  }

  // Tail expansion after the last hunk
  if (canExpand && hunks.length > 0 && prevLastNew < totalNew) {
    const last = hunks[hunks.length - 1];
    const lastOld = lastWith(last.lines, 'oldLine') ?? 0;
    const delta = lastOld - prevLastNew;
    const tailSize = totalNew - prevLastNew;
    const revealed = Math.min(tailSize, expandedLines.tail ?? 0);
    if (revealed > 0) {
      rows.push(...contextRows(prevLastNew + 1, prevLastNew + revealed, delta, 'tail'));
    }
    if (tailSize - revealed > 0) {
      rows.push({
        type: 'expand',
        key: 'xtail',
        gapKey: 'tail',
        remaining: tailSize - revealed,
        direction: 'down',
      });
    }
  }
  const offsets = [0];
  for (const row of rows) {
    const height = row.type === 'header' || row.type === 'expand' ? CONTROL_HEIGHT : LINE_HEIGHT;
    offsets.push(offsets[offsets.length - 1] + height);
  }
  return { rows, offsets };
});

// The parent is the vertical scroller in both inline and fullscreen review.
let detachScroll: (() => void) | undefined;
onMounted(() => {
  const parent = containerRef.value?.parentElement;
  if (!parent) return;
  const sync = () => {
    scrollTop.value = parent.scrollTop;
    viewport.value = parent.clientHeight;
  };
  const resize = new ResizeObserver(sync);
  resize.observe(parent);
  parent.addEventListener('scroll', sync, { passive: true });
  sync();
  detachScroll = () => {
    resize.disconnect();
    parent.removeEventListener('scroll', sync);
  };
});
onUnmounted(() => detachScroll?.());

const visible = computed(() => {
  const { rows, offsets } = rowsInfo.value;
  function indexAt(y: number): number {
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid + 1] <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  const first = Math.max(0, indexAt(scrollTop.value) - 40);
  const end = Math.min(rows.length, indexAt(scrollTop.value + viewport.value) + 41);
  return { before: offsets[first], after: offsets[rows.length] - offsets[end], rows: rows.slice(first, end) };
});

function expand(gapKey: string): void {
  expandedLines[gapKey] = (expandedLines[gapKey] ?? 0) + EXPAND_STEP;
}

function lineBg(kind: string, state?: DiffHunkView['state']): string {
  if (state === 'rejected') return 'transparent';
  if (kind === 'add') return 'var(--vc-diff-add-bg)';
  if (kind === 'del') return 'var(--vc-diff-del-bg)';
  if (kind === 'empty') return 'var(--vc-bg-subtle)';
  return 'transparent';
}

function signFor(kind: string): string {
  return kind === 'add' ? '+' : kind === 'del' ? '-' : ' ';
}

function hunkStateLabel(state: DiffHunkView['state']): string {
  if (state === 'accepted') return t('diff.hunkAccepted');
  if (state === 'rejected') return t('diff.hunkRejected');
  return t('diff.hunkPending');
}

function onMouseUp(): void {
  const sel = window.getSelection();
  const text = sel?.toString() ?? '';
  const container = containerRef.value;
  if (!sel || !container || !text.trim() || sel.rangeCount === 0 || !container.contains(sel.anchorNode)) {
    askPos.value = null;
    return;
  }
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  askPos.value = {
    top: rect.bottom - cRect.top + container.scrollTop + 4,
    left: Math.max(4, Math.min(rect.left - cRect.left, cRect.width - 150)),
    text: text.replace(/\u00a0/g, ' ').trim(),
  };
}

function askAboutSelection(): void {
  if (!askPos.value) return;
  emit('ask', askPos.value.text);
  askPos.value = null;
  window.getSelection()?.removeAllRanges();
}
</script>

<template>
  <div
    ref="containerRef"
    class="relative font-mono text-[11px] leading-[17px] overflow-x-auto"
    :style="{ backgroundColor: 'var(--vc-code-bg)' }"
    data-testid="diff-view"
    @mouseup="onMouseUp"
  >
    <div v-if="detail.hunks.length === 0" class="px-3 py-2 font-sans" :style="{ color: 'var(--vc-fg-muted)' }">
      {{ t('diff.noTextChanges') }}
    </div>

    <div aria-hidden="true" :style="{ height: `${visible.before}px` }" />
    <template v-for="row in visible.rows" :key="row.key">
      <!-- Context expansion control -->
      <button
        v-if="row.type === 'expand'"
        :style="{ height: `${CONTROL_HEIGHT}px`, color: 'var(--vc-link)', backgroundColor: 'var(--vc-bg-subtle)' }"
        type="button"
        class="w-full flex items-center gap-1.5 px-2 py-0.5 text-[10.5px] font-sans cursor-pointer vc-hover select-none"
        @click="expand(row.gapKey)"
      >
        <component :is="row.direction === 'up' ? ChevronsUp : ChevronsDown" class="w-3 h-3" />
        <span>{{ t('diff.expandLines', { count: Math.min(10, row.remaining), total: row.remaining }) }}</span>
      </button>

      <!-- Hunk header with Accept / Reject -->
      <div
        v-else-if="row.type === 'header'"
        class="flex items-center justify-between gap-2 px-2 py-0.5 select-none border-y"
        :style="{
          height: `${CONTROL_HEIGHT}px`,
          borderColor: 'var(--vc-border-subtle)',
          backgroundColor: 'var(--vc-bg-subtle)',
          color: 'var(--vc-fg-faint)',
        }"
        data-testid="diff-hunk-header"
      >
        <span class="truncate">
          @@ -{{ row.hunk.oldStart }},{{ row.hunk.oldLines }} +{{ row.hunk.newStart }},{{ row.hunk.newLines }} @@
        </span>
        <div class="flex items-center gap-1 shrink-0 font-sans">
          <span
            class="px-1 rounded text-[9.5px]"
            :style="{
              color:
                row.hunk.state === 'accepted'
                  ? 'var(--vc-success)'
                  : row.hunk.state === 'rejected'
                    ? 'var(--vc-fg-muted)'
                    : 'var(--vc-brand)',
            }"
          >
            {{ hunkStateLabel(row.hunk.state) }}
          </span>
          <button
            v-if="row.hunk.state !== 'accepted'"
            type="button"
            class="inline-flex items-center gap-0.5 px-1 py-px rounded text-[10px] cursor-pointer vc-hover disabled:opacity-40 disabled:cursor-not-allowed"
            :style="{ color: 'var(--vc-success)' }"
            :disabled="readOnly"
            :title="row.hunk.state === 'rejected' ? t('diff.reapplyHunk') : t('diff.acceptHunk')"
            data-testid="diff-hunk-accept"
            @click="emit('review', 'accept', [row.hunk.id])"
          >
            <component :is="row.hunk.state === 'rejected' ? RotateCcw : Check" class="w-3 h-3" />
            <span>{{ row.hunk.state === 'rejected' ? t('diff.reapply') : t('diff.accept') }}</span>
          </button>
          <button
            v-if="row.hunk.state !== 'rejected'"
            type="button"
            class="inline-flex items-center gap-0.5 px-1 py-px rounded text-[10px] cursor-pointer vc-hover disabled:opacity-40 disabled:cursor-not-allowed"
            :style="{ color: 'var(--vc-danger)' }"
            :disabled="readOnly"
            :title="t('diff.rejectHunk')"
            data-testid="diff-hunk-reject"
            @click="emit('review', 'reject', [row.hunk.id])"
          >
            <X class="w-3 h-3" />
            <span>{{ t('diff.reject') }}</span>
          </button>
        </div>
      </div>

      <!-- Unified line -->
      <div
        v-else-if="row.type === 'line'"
        class="flex min-w-max h-[17px]"
        :style="{
          backgroundColor: lineBg(row.kind, row.state),
          opacity: row.state === 'rejected' && row.kind !== 'ctx' ? 0.5 : 1,
        }"
      >
        <span class="w-9 shrink-0 text-right pr-1 select-none" :style="{ color: 'var(--vc-fg-faint)' }">
          {{ row.oldNo ?? '' }}
        </span>
        <span class="w-9 shrink-0 text-right pr-1 select-none" :style="{ color: 'var(--vc-fg-faint)' }">
          {{ row.newNo ?? '' }}
        </span>
        <span
          class="w-4 shrink-0 text-center select-none"
          :style="{
            color:
              row.kind === 'add'
                ? 'var(--vc-diff-add-fg)'
                : row.kind === 'del'
                  ? 'var(--vc-diff-del-fg)'
                  : 'var(--vc-fg-faint)',
          }"
        >
          {{ signFor(row.kind) }}
        </span>
        <!-- eslint-disable-next-line vue/no-v-html -->
        <span
          class="whitespace-pre pr-3 hljs"
          :class="{ 'line-through': row.state === 'rejected' && row.kind === 'add' }"
          v-html="highlightLine(row.text, lang) || ' '"
        />
      </div>

      <!-- Split (side-by-side) pair -->
      <div v-else-if="row.type === 'pair'" class="grid grid-cols-2 min-w-max h-[17px]">
        <div
          class="flex border-r"
          :style="{
            borderColor: 'var(--vc-border-subtle)',
            backgroundColor: lineBg(row.left.kind, row.state),
            opacity: row.state === 'rejected' && row.left.kind === 'del' ? 0.6 : 1,
          }"
        >
          <span class="w-9 shrink-0 text-right pr-1 select-none" :style="{ color: 'var(--vc-fg-faint)' }">
            {{ row.left.no ?? '' }}
          </span>
          <!-- eslint-disable-next-line vue/no-v-html -->
          <span class="whitespace-pre pr-2 pl-1 hljs" v-html="highlightLine(row.left.text, lang) || ' '" />
        </div>
        <div
          class="flex"
          :style="{
            backgroundColor: lineBg(row.right.kind, row.state),
            opacity: row.state === 'rejected' && row.right.kind === 'add' ? 0.5 : 1,
          }"
        >
          <span class="w-9 shrink-0 text-right pr-1 select-none" :style="{ color: 'var(--vc-fg-faint)' }">
            {{ row.right.no ?? '' }}
          </span>
          <!-- eslint-disable-next-line vue/no-v-html -->
          <span
            class="whitespace-pre pr-2 pl-1 hljs"
            :class="{ 'line-through': row.state === 'rejected' && row.right.kind === 'add' }"
            v-html="highlightLine(row.right.text, lang) || ' '"
          />
        </div>
      </div>
    </template>

    <div aria-hidden="true" :style="{ height: `${visible.after}px` }" />

    <!-- Selection "Ask about this" floating action -->
    <button
      v-if="askPos"
      type="button"
      class="absolute z-10 inline-flex items-center gap-1 px-2 py-1 rounded-md border shadow-lg text-[11px] font-sans cursor-pointer"
      :style="{
        top: `${askPos.top}px`,
        left: `${askPos.left}px`,
        backgroundColor: 'var(--vc-bg-elevated)',
        borderColor: 'var(--vc-brand-border)',
        color: 'var(--vc-fg)',
      }"
      data-testid="diff-ask"
      @mousedown.prevent
      @click="askAboutSelection"
    >
      <MessageSquarePlus class="w-3 h-3" :style="{ color: 'var(--vc-brand)' }" />
      <span>{{ t('diff.askAboutSelection') }}</span>
    </button>
  </div>
</template>
