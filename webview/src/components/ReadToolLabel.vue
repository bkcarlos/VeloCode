<script setup lang="ts">
import { computed, ref } from 'vue';
import { Copy, Check } from 'lucide-vue-next';
import { formatReadLabel, groupReadsByFile, parseNumberedLines, type ReadRangeInfo } from '@shared/readLabel';
import type { ToolCallState } from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';
import { highlightLine, languageFromPath } from '../utils/highlight';
import HoverPreviewPopover from './HoverPreviewPopover.vue';
import MarkdownView from './MarkdownView.vue';

/**
 * REQ-09: minimal `read auth.ts:40-120` label (same-file reads merged: `read auth.ts:1-50, 180-240`).
 * Each range previews on hover (200ms) with real line numbers + highlighting — exactly the text the
 * model received — and can be pinned by clicking, with an "open in editor" secondary action.
 */

const { t } = useI18n();

const props = defineProps<{
  /** Read tool calls for one file */
  tools: ToolCallState[];
}>();

const group = computed(() => groupReadsByFile(props.tools)[0]);
const fileName = computed(() => (group.value?.filePath ?? '').split('/').pop() || group.value?.filePath || '');
const dirName = computed(() => {
  const p = group.value?.filePath ?? '';
  const idx = p.lastIndexOf('/');
  return idx > 0 ? p.slice(0, idx) : '';
});
const lang = computed(() => languageFromPath(group.value?.filePath ?? ''));
const isMarkdown = computed(() => /\.(md|markdown)$/i.test(group.value?.filePath ?? ''));
const running = computed(() => props.tools.some((tl) => tl.status === 'running'));
const anyTruncated = computed(() => group.value?.ranges.some((r) => r.truncated) ?? false);
const failed = computed(() => props.tools.every((tl) => tl.status === 'error' || tl.status === 'denied'));
const fullLabel = computed(() => (group.value ? formatReadLabel(fileName.value, group.value.ranges) : ''));

const renderMarkdown = ref<Record<string, boolean>>({});
const copiedId = ref<string | null>(null);

function toolFor(r: ReadRangeInfo): ToolCallState | undefined {
  return props.tools.find((tl) => tl.toolUseId === r.toolUseId);
}

function previewLines(r: ReadRangeInfo) {
  const content = toolFor(r)?.readMeta?.content ?? '';
  return parseNumberedLines(content).map((l) => ({
    ...l,
    html: l.no !== undefined ? highlightLine(l.text, lang.value) || ' ' : '',
  }));
}

function rawCode(r: ReadRangeInfo): string {
  const content = toolFor(r)?.readMeta?.content ?? '';
  return parseNumberedLines(content)
    .filter((l) => l.no !== undefined)
    .map((l) => l.text)
    .join('\n');
}

async function copy(r: ReadRangeInfo): Promise<void> {
  try {
    await navigator.clipboard.writeText(rawCode(r));
    copiedId.value = r.toolUseId;
    setTimeout(() => {
      if (copiedId.value === r.toolUseId) copiedId.value = null;
    }, 1200);
  } catch {
    // ignore
  }
}

function openInEditor(r: ReadRangeInfo): void {
  const tool = toolFor(r);
  const path = tool?.readMeta?.filePath ?? group.value?.filePath;
  if (!path) return;
  void rpc('ide:openFile', { path, line: r.start, endLine: r.end }).catch(() => undefined);
}
</script>

<template>
  <div
    v-if="group"
    class="flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs min-w-0"
    data-testid="read-label"
    :title="group.filePath"
  >
    <span
      class="w-[7px] h-[7px] rounded-full shrink-0"
      :class="{ 'vc-dot-running': running }"
      :style="{
        backgroundColor: failed ? 'var(--vc-danger)' : running ? 'var(--vc-brand)' : 'var(--vc-success)',
        opacity: running ? 1 : 0.85,
      }"
    />
    <span class="font-mono text-[11.5px] min-w-0 truncate" :class="{ 'vc-shimmer': running }" :aria-label="fullLabel">
      <span :style="{ color: 'var(--vc-fg-faint)' }">read </span>
      <span class="font-medium" :style="{ color: 'var(--vc-fg)' }">{{ fileName }}</span>
      <span :style="{ color: 'var(--vc-fg-faint)' }">:</span>
      <template v-for="(r, idx) in group.ranges" :key="r.toolUseId">
        <span v-if="idx > 0" :style="{ color: 'var(--vc-fg-faint)' }">, </span>
        <HoverPreviewPopover
          :title="group.filePath"
          :subtitle="r.isAll ? t('read.wholeFile') : `L${r.start}${r.end ? `-${r.end}` : '+'}`"
          openable
          :disabled="!toolFor(r)?.readMeta?.content"
          @open-editor="openInEditor(r)"
        >
          <span
            class="cursor-pointer rounded px-0.5 hover:underline"
            :style="{ color: 'var(--vc-link)' }"
            data-testid="read-range"
          >{{ r.label }}</span>
          <template #actions>
            <button
              v-if="isMarkdown"
              type="button"
              class="px-1 rounded text-[10px] vc-hover cursor-pointer"
              :style="{ color: 'var(--vc-fg-muted)' }"
              @click="renderMarkdown[r.toolUseId] = !renderMarkdown[r.toolUseId]"
            >
              {{ renderMarkdown[r.toolUseId] ? t('read.raw') : t('read.rendered') }}
            </button>
            <button
              type="button"
              class="p-0.5 rounded vc-hover cursor-pointer opacity-70 hover:opacity-100"
              :title="t('common.copy')"
              @click="copy(r)"
            >
              <component :is="copiedId === r.toolUseId ? Check : Copy" class="w-3 h-3" />
            </button>
          </template>
          <template #content>
            <div v-if="isMarkdown && renderMarkdown[r.toolUseId]" class="p-2 text-[12px]">
              <MarkdownView :content="rawCode(r)" />
            </div>
            <div v-else class="font-mono text-[11px] leading-[17px] py-1" :style="{ backgroundColor: 'var(--vc-code-bg)' }">
              <div v-for="(line, i) in previewLines(r)" :key="i" class="flex min-w-max">
                <template v-if="line.no !== undefined">
                  <span class="w-10 shrink-0 text-right pr-2 select-none" :style="{ color: 'var(--vc-fg-faint)' }">{{ line.no }}</span>
                  <!-- eslint-disable-next-line vue/no-v-html -->
                  <span class="whitespace-pre pr-3 hljs" v-html="line.html" />
                </template>
                <span v-else class="px-3 italic font-sans text-[10.5px]" :style="{ color: 'var(--vc-warn)' }">{{ line.text }}</span>
              </div>
            </div>
          </template>
        </HoverPreviewPopover>
      </template>
    </span>
    <span v-if="dirName" class="text-[10.5px] truncate hidden sm:inline" :style="{ color: 'var(--vc-fg-faint)' }">{{ dirName }}</span>
    <span
      v-if="anyTruncated"
      class="px-1 rounded text-[9.5px] shrink-0"
      :style="{ backgroundColor: 'var(--vc-warn-soft)', color: 'var(--vc-warn)' }"
      :title="t('read.truncatedTitle')"
    >
      {{ t('read.truncated') }}
    </span>
    <span v-if="tools.length > 1" class="text-[10px] font-mono shrink-0" :style="{ color: 'var(--vc-fg-faint)' }">×{{ tools.length }}</span>
  </div>
</template>
