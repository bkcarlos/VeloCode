<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js/lib/common';
import { BarChart3 } from 'lucide-vue-next';
import { extractPathCandidates } from '@shared/pathLinks';
import { splitMarkdownBlocks } from '@shared/visualization';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';
import ChartCard from './ChartCard.vue';
import MermaidCard from './MermaidCard.vue';

const { locale, t } = useI18n();

const props = defineProps<{
  content: string;
}>();

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  highlight(str: string, lang: string): string {
    const cleanLang = (lang || '').trim().toLowerCase();
    let highlighted = escapeHtml(str);
    if (cleanLang && hljs.getLanguage(cleanLang)) {
      try {
        highlighted = hljs.highlight(str, { language: cleanLang, ignoreIllegals: true }).value;
      } catch {
        highlighted = escapeHtml(str);
      }
    }
    const label = cleanLang || 'text';
    const encodedRaw = encodeURIComponent(str);
    // Starting with <pre> tells markdown-it not to add a second pre/code wrapper.
    return `<pre class="vc-code-block"><code class="hljs language-${escapeHtml(label)}">${highlighted}</code><button type="button" class="vc-code-copy" data-code="${encodedRaw}">${escapeHtml(t('common.copy'))}</button></pre>`;
  },
});

// Wrap tables in a scrollable container so wide tables never overflow the sidebar
const defaultTableOpen = md.renderer.rules.table_open;
const defaultTableClose = md.renderer.rules.table_close;
md.renderer.rules.table_open = (tokens, idx, options, env, self) =>
  `<div class="vc-table-wrap">${defaultTableOpen ? defaultTableOpen(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options)}`;
md.renderer.rules.table_close = (tokens, idx, options, env, self) =>
  `${defaultTableClose ? defaultTableClose(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options)}</div>`;

const blocks = computed(() => splitMarkdownBlocks(props.content || ''));
const visualizedBlocks = reactive<Record<number, boolean>>({});
const containerRef = ref<HTMLElement | null>(null);

function renderMarkdownChunk(raw: string): string {
  void locale.value;
  return md.render(raw);
}

async function handleClick(event: MouseEvent): Promise<void> {
  const target = event.target as HTMLElement | null;
  // Relative Markdown links like [App.vue](webview/src/App.vue#L10) open in the editor instead of navigating the webview
  const anchor = target?.closest('a');
  if (anchor) {
    const href = anchor.getAttribute('href') ?? '';
    if (href && !/^(https?:|mailto:|#)/i.test(href)) {
      event.preventDefault();
      const decoded = decodeURIComponent(href.replace(/^file:\/\//, ''));
      const cand = extractPathCandidates(decoded)[0];
      void rpc('ide:openFile', {
        path: cand?.path ?? decoded,
        line: cand?.line,
        column: cand?.column,
        endLine: cand?.endLine,
        split: event.metaKey || event.ctrlKey,
      }).catch(() => undefined);
    }
    return;
  }
  if (!target || !target.classList.contains('vc-code-copy')) {
    return;
  }
  const encoded = target.getAttribute('data-code');
  if (!encoded) {
    return;
  }
  try {
    await navigator.clipboard.writeText(decodeURIComponent(encoded));
    target.textContent = t('common.copied');
    setTimeout(() => {
      target.textContent = t('common.copy');
    }, 1200);
  } catch {
    // Clipboard unavailable in some restricted contexts
  }
}
</script>

<template>
  <div ref="containerRef" v-path-links class="vc-md" @click="handleClick">
    <template v-for="(block, idx) in blocks" :key="idx">
      <!-- Standard Markdown prose/code -->
      <div v-if="block.kind === 'markdown'" v-html="renderMarkdownChunk(block.raw)" />

      <!-- Inline Mermaid Diagram (REQ-12) -->
      <MermaidCard
        v-else-if="block.kind === 'mermaid'"
        :source="block.raw"
        :incomplete="block.incomplete"
      />

      <!-- Declarative Chart JSON Block (REQ-12) -->
      <ChartCard
        v-else-if="block.kind === 'chart'"
        :raw-json="block.raw"
        :incomplete="block.incomplete"
      />

      <!-- Auto-detected Markdown Table with One-Click Visualize (REQ-12) -->
      <div v-else-if="block.kind === 'table'" class="my-2">
        <ChartCard
          v-if="visualizedBlocks[idx] && block.dataset"
          :dataset="block.dataset"
          dismissible
          @close="visualizedBlocks[idx] = false"
        />
        <div v-else class="relative group/viz">
          <div class="flex justify-end mb-1">
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10.5px] vc-hover cursor-pointer"
              :style="{
                borderColor: 'var(--vc-brand-border)',
                backgroundColor: 'var(--vc-brand-soft)',
                color: 'var(--vc-brand)',
              }"
              @click="visualizedBlocks[idx] = true"
            >
              <BarChart3 class="w-3 h-3" />
              <span>{{ t('viz.visualizeBtn') }}</span>
            </button>
          </div>
          <div v-html="renderMarkdownChunk(block.raw)" />
        </div>
      </div>

      <!-- Auto-detected JSON / CSV Data Block with One-Click Visualize (REQ-12) -->
      <div v-else-if="block.kind === 'data'" class="my-2">
        <ChartCard
          v-if="visualizedBlocks[idx] && block.dataset"
          :dataset="block.dataset"
          dismissible
          @close="visualizedBlocks[idx] = false"
        />
        <div v-else>
          <div class="flex justify-end mb-1">
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10.5px] vc-hover cursor-pointer"
              :style="{
                borderColor: 'var(--vc-brand-border)',
                backgroundColor: 'var(--vc-brand-soft)',
                color: 'var(--vc-brand)',
              }"
              @click="visualizedBlocks[idx] = true"
            >
              <BarChart3 class="w-3 h-3" />
              <span>{{ t('viz.visualizeBtn') }}</span>
            </button>
          </div>
          <div v-html="renderMarkdownChunk('```' + block.lang + '\n' + block.raw + '\n```')" />
        </div>
      </div>
    </template>
  </div>
</template>
