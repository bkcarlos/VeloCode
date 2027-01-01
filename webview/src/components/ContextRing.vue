<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ContextUsage, ModelProfilePublic } from '@shared/types';
import { contextWindowOptions } from '@shared/contextWindow';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';

const props = defineProps<{
  sessionId: string;
  profile?: ModelProfilePublic;
  running: boolean;
  compacting: boolean;
}>();
const emit = defineEmits<{ compact: [] }>();
const { t } = useI18n();
const usage = ref<ContextUsage>();
const busy = computed(() => props.running || props.compacting);
const customWindow = computed(() => props.profile?.availableModels?.find(m => m.id === props.profile?.modelId)?.contextWindowOverride);
const windowMode = computed(() => {
  const profile = props.profile;
  return contextWindowOptions(profile?.availableModels?.find(m => m.id === profile.modelId))?.mode;
});
const percent = computed(() => usage.value ? 100 * usage.value.total / usage.value.window : 0);
const label = computed(() => `${Number(percent.value.toFixed(1))}%`);
const categories = ['system', 'summary', 'user', 'assistant', 'tools'] as const;
const format = new Intl.NumberFormat().format;

watch(() => [props.sessionId, props.profile?.modelId ?? '', props.running, props.compacting,
  props.profile?.id, props.profile?.modelsFetchedAt, windowMode.value, customWindow.value] as const,
  ([id, model, running, , profileId], previous, cleanup) => {
    if (id !== previous?.[0] || model !== previous?.[1] || profileId !== previous?.[4]) usage.value = undefined;
    if (!id) return;
    let cancelled = false;
    let timer: number | undefined;
    cleanup(() => { cancelled = true; window.clearTimeout(timer); });
    async function refresh() {
      try {
        const result = await rpc('chat:contextUsage', { modelId: model });
        if (!cancelled) usage.value = result;
      } catch { /* Keep the last estimate if the host is temporarily unavailable. */ }
      if (running && !cancelled) timer = window.setTimeout(refresh, 2000);
    }
    void refresh();
  }, { immediate: true });

function compact() {
  if (!busy.value) emit('compact');
}
</script>

<template>
  <button type="button" class="context-ring vc-hover" :aria-disabled="busy"
    :aria-label="`${t('context.usage')} ${label}`" aria-describedby="context-detail"
    @dblclick.stop="compact" @keydown.enter.prevent="compact" @keydown.space.prevent="compact">
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
      <circle cx="10" cy="10" r="8" opacity="0.3" />
      <circle cx="10" cy="10" r="8" pathLength="100" transform="rotate(-90 10 10)"
        :stroke="percent >= 90 ? 'var(--vc-danger)' : percent >= 65 ? 'var(--vc-warn)' : 'var(--vc-brand)'"
        :stroke-dasharray="`${Math.min(100, percent)} 100`" />
    </svg>
  </button>
  <div v-if="usage" id="context-detail" role="tooltip" class="context-detail">
    <strong>{{ t('context.usage') }} <span>{{ label }}</span></strong>
    <div class="muted">{{ format(usage.total) }} / {{ format(usage.window) }} tokens</div>
    <div v-if="customWindow">{{ t('context.window') }} <span>{{ t('context.custom') }}</span></div>
    <div v-else-if="windowMode">{{ t('context.window') }} <span>{{ t(`context.${windowMode}`) }}</span></div>
    <div v-for="key in categories" :key="key">{{ t(`context.${key}`) }} <span>{{ format(usage.parts[key]) }}</span></div>
    <div>{{ t('context.remaining') }} <span>{{ format(Math.max(0, usage.window - usage.total)) }}</span></div>
    <div class="muted hint">{{ t(busy ? 'context.busy' : 'context.compact') }}</div>
    <div v-if="windowMode && !busy" class="muted">{{ t('context.windowLocation') }}</div>
  </div>
</template>

<style scoped>
.context-ring { display: grid; place-items: center; width: 26px; height: 27px; border-radius: 7px; cursor: pointer; }
.context-ring[aria-disabled=true] { cursor: default; }
.context-detail {
  display: none; position: absolute; bottom: calc(100% + 8px); right: 0; z-index: 35;
  width: 240px; max-width: 100%; padding: 10px 12px; pointer-events: none;
  font-size: 12px; line-height: 1.65; font-variant-numeric: tabular-nums;
  color: var(--vc-fg); background: var(--vc-bg-elevated); border: 1px solid var(--vc-border);
  border-radius: 9px; box-shadow: 0 4px 16px rgb(0 0 0 / 16%);
}
.context-ring:is(:hover, :focus-visible) + .context-detail { display: block; }
.context-detail span { float: right; }
.muted { color: var(--vc-fg-muted); margin-bottom: 5px; }
.hint { border-top: 1px solid var(--vc-border); padding-top: 5px; margin: 5px 0 0; }
</style>
