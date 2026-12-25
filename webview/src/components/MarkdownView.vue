<script setup lang="ts">
import { computed, ref } from 'vue';
import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js/lib/common';
import { extractPathCandidates } from '@shared/pathLinks';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';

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
    return `<div class="vc-code-block"><div class="vc-code-header"><span>${escapeHtml(label)}</span><button type="button" class="vc-code-copy" data-code="${encodedRaw}">${escapeHtml(t('common.copy'))}</button></div><pre><code class="hljs language-${escapeHtml(label)}">${highlighted}</code></pre></div>`;
  },
});

// Wrap tables in a scrollable container so wide tables never overflow the sidebar
const defaultTableOpen = md.renderer.rules.table_open;
const defaultTableClose = md.renderer.rules.table_close;
md.renderer.rules.table_open = (tokens, idx, options, env, self) =>
  `<div class="vc-table-wrap">${defaultTableOpen ? defaultTableOpen(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options)}`;
md.renderer.rules.table_close = (tokens, idx, options, env, self) =>
  `${defaultTableClose ? defaultTableClose(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options)}</div>`;

// Reference locale.value so code block "Copy" buttons re-render when language switches
const renderedHtml = computed(() => {
  void locale.value;
  return md.render(props.content || '');
});
const containerRef = ref<HTMLElement | null>(null);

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
  <div ref="containerRef" v-path-links class="vc-md" v-html="renderedHtml" @click="handleClick" />
</template>
