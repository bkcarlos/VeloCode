<script setup lang="ts">
import { computed, ref } from 'vue';
import { AlertTriangle, ChevronDown, ChevronRight, Code2 } from 'lucide-vue-next';
import { formatCodeRefLabel, snippetsEquivalent } from '@shared/codeRef';
import type { CodeSnippetRef } from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';
import { highlightLine, languageFromPath } from '../utils/highlight';
import HoverPreviewPopover from './HoverPreviewPopover.vue';

/**
 * REQ-08: semantic code reference chip (`auth.ts · validateToken (L42-68)`).
 * Hover → highlighted snapshot preview; click → expand/collapse inline (no editor jump);
 * snapshot is the code as sent, with an "original location changed" badge when the file drifted.
 */

const { t } = useI18n();

const props = defineProps<{
  snippet: CodeSnippetRef;
}>();

const expanded = ref(false);
const drift = ref<'unknown' | 'same' | 'changed' | 'missing'>('unknown');
let checking = false;

const label = computed(() => formatCodeRefLabel(props.snippet));
const lang = computed(() => languageFromPath(props.snippet.relativePath));
const lines = computed(() =>
  props.snippet.code.split('\n').map((text, idx) => ({
    no: props.snippet.startLine + idx,
    html: highlightLine(text, lang.value) || ' ',
  })),
);

async function checkDrift(): Promise<void> {
  if (checking || drift.value !== 'unknown') return;
  checking = true;
  try {
    const res = await rpc('ide:readRange', {
      path: props.snippet.filePath || props.snippet.relativePath,
      startLine: props.snippet.startLine,
      endLine: props.snippet.endLine,
    });
    if (!res.exists) drift.value = 'missing';
    else drift.value = snippetsEquivalent(res.text ?? '', props.snippet.code) ? 'same' : 'changed';
  } catch {
    drift.value = 'unknown';
  } finally {
    checking = false;
  }
}

function toggle(): void {
  expanded.value = !expanded.value;
  if (expanded.value) void checkDrift();
}

function openInEditor(): void {
  void rpc('ide:openFile', {
    path: props.snippet.filePath || props.snippet.relativePath,
    line: props.snippet.startLine,
    endLine: props.snippet.endLine,
  }).catch(() => undefined);
}
</script>

<template>
  <span class="inline-flex flex-col max-w-full" data-testid="code-ref">
    <HoverPreviewPopover
      :title="snippet.relativePath"
      :subtitle="`L${snippet.startLine}-${snippet.endLine}${snippet.symbolName ? ` · ${snippet.symbolName}` : ''}`"
      openable
      :pin-on-click="false"
      @show="checkDrift"
      @open-editor="openInEditor"
    >
      <button
        type="button"
        class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] font-mono cursor-pointer max-w-full"
        :style="{ backgroundColor: 'var(--vc-code-bg)', color: 'var(--vc-fg-muted)' }"
        :title="t('codeRef.toggleTitle')"
        @click="toggle"
      >
        <component :is="expanded ? ChevronDown : ChevronRight" class="w-3 h-3 shrink-0 opacity-60" />
        <Code2 class="w-3 h-3 shrink-0" :style="{ color: 'var(--vc-brand)' }" />
        <span class="truncate">{{ label }}</span>
        <AlertTriangle
          v-if="drift === 'changed' || drift === 'missing'"
          class="w-3 h-3 shrink-0"
          :style="{ color: 'var(--vc-warn)' }"
        />
      </button>
      <template #content>
        <div
          v-if="drift === 'changed' || drift === 'missing'"
          class="px-2 py-1 text-[10.5px] border-b"
          :style="{ color: 'var(--vc-warn)', borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-warn-soft)' }"
        >
          {{ drift === 'missing' ? t('codeRef.missing') : t('codeRef.changed') }}
        </div>
        <div class="font-mono text-[11px] leading-[17px] py-1" :style="{ backgroundColor: 'var(--vc-code-bg)' }">
          <div v-for="line in lines" :key="line.no" class="flex min-w-max">
            <span class="w-10 shrink-0 text-right pr-2 select-none" :style="{ color: 'var(--vc-fg-faint)' }">{{ line.no }}</span>
            <!-- eslint-disable-next-line vue/no-v-html -->
            <span class="whitespace-pre pr-3 hljs" v-html="line.html" />
          </div>
        </div>
      </template>
    </HoverPreviewPopover>

    <!-- Inline expansion inside the conversation (no editor jump) -->
    <div
      v-if="expanded"
      class="mt-1 rounded-md border overflow-auto max-h-72 font-mono text-[11px] leading-[17px]"
      :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-code-bg)' }"
    >
      <div
        v-if="drift === 'changed' || drift === 'missing'"
        class="px-2 py-1 text-[10.5px] font-sans sticky top-0"
        :style="{ color: 'var(--vc-warn)', backgroundColor: 'var(--vc-warn-soft)' }"
      >
        {{ drift === 'missing' ? t('codeRef.missing') : t('codeRef.changed') }}
      </div>
      <div v-for="line in lines" :key="line.no" class="flex min-w-max">
        <span class="w-10 shrink-0 text-right pr-2 select-none" :style="{ color: 'var(--vc-fg-faint)' }">{{ line.no }}</span>
        <!-- eslint-disable-next-line vue/no-v-html -->
        <span class="whitespace-pre pr-3 hljs" v-html="line.html" />
      </div>
    </div>
  </span>
</template>
