<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { ChevronDown, ChevronRight, Columns2, ExternalLink, Maximize2, Minimize2, Rows2 } from 'lucide-vue-next';
import type { FileChangeRecord, FileDiffDetail } from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';
import DiffView from './DiffView.vue';

const { t } = useI18n();
const props = defineProps<{ change: FileChangeRecord }>();
const emit = defineEmits<{
  openDiff: [];
  ask: [prompt: string];
}>();

const row = ref<HTMLElement>();
const dialog = ref<HTMLDialogElement>();
const collapsed = ref(false);
const overflowing = ref(false);
const fullscreen = ref(false);
const scroller = ref<HTMLElement>();
const zoomButton = ref<HTMLButtonElement>();
const inlineHeight = ref(0);
let inlineScrollTop = 0;
const viewMode = ref<'unified' | 'split'>('unified');
const path = computed(() => {
  const parts = props.change.relativePath.replace(/\\/g, '/').split('/');
  return { name: parts.pop(), dir: parts.join('/') };
});

// Avoid fetching every snapshot in a long chat when it opens.
const nearby = ref(false);
const detail = shallowRef<FileDiffDetail | null>();
let observer: IntersectionObserver;
onMounted(() => {
  observer = new IntersectionObserver(([entry]) => {
    nearby.value = entry.isIntersecting;
  }, { rootMargin: '300px' });
  observer.observe(row.value!);
});
onUnmounted(() => observer.disconnect());

let requestedVersion: number | undefined;
watch(
  () => {
    if (collapsed.value || (!nearby.value && !fullscreen.value)) return;
    return props.change.version ?? 0;
  },
  async (version) => {
    if (version === undefined || version === requestedVersion) return;
    requestedVersion = version;
    try {
      const res = await rpc('diff:get', { changeId: props.change.id });
      if (version === requestedVersion) detail.value = res.available && res.detail ? res.detail : null;
    } catch {
      if (version === requestedVersion) detail.value = null;
    }
  },
);

async function toggleFullscreen(): Promise<void> {
  if (fullscreen.value) {
    dialog.value?.close();
    return;
  }
  // Keep the chat layout in place while the same preview moves into the dialog.
  inlineHeight.value = row.value!.getBoundingClientRect().height;
  inlineScrollTop = scroller.value!.scrollTop;
  fullscreen.value = true;
  await nextTick();
  dialog.value?.showModal();
  if (scroller.value) scroller.value.scrollTop = inlineScrollTop;
  zoomButton.value?.focus({ preventScroll: true });
}

async function onClose(): Promise<void> {
  fullscreen.value = false;
  await nextTick();
  if (scroller.value) scroller.value.scrollTop = inlineScrollTop;
  if (document.activeElement === document.body) zoomButton.value?.focus({ preventScroll: true });
}

function onAsk(selected: string): void {
  if (fullscreen.value) dialog.value?.close();
  emit('ask', t('diff.askPromptTemplate', { file: props.change.relativePath }) + `\n\`\`\`\n${selected}\n\`\`\`\n`);
}
</script>

<template>
  <section
    ref="row"
    class="border-t border-(--vc-border)"
    :style="{ height: fullscreen ? inlineHeight + 'px' : undefined }"
    data-testid="diff-file-row"
  >
    <dialog
      ref="dialog"
      class="fixed inset-2 m-auto h-auto w-auto max-h-none max-w-none overflow-hidden rounded-lg border border-(--vc-border) bg-(--vc-bg-elevated) text-(--vc-fg) shadow-2xl backdrop:bg-black/40"
      :aria-label="change.relativePath"
      @close="onClose"
      @click.self="dialog?.close()"
    />
    <Teleport :to="dialog" :disabled="!fullscreen">
      <div class="flex flex-col" :class="{ 'h-full': fullscreen }">
        <div class="@container flex items-center gap-0.5 px-2 py-1 shrink-0 text-(--vc-fg-muted)">
          <button
            type="button"
            class="flex items-center gap-1.5 min-w-0 flex-1 text-left font-mono text-[11px] py-1"
            :class="{ 'cursor-pointer': !fullscreen }"
            :title="change.relativePath"
            :aria-expanded="!collapsed"
            :disabled="fullscreen"
            @click="collapsed = !collapsed"
          >
            <component v-if="!fullscreen" :is="collapsed ? ChevronRight : ChevronDown" class="size-3.5 shrink-0" />
            <span class="font-semibold" :class="{
              'text-(--vc-diff-add-fg)': change.status === 'created',
              'text-(--vc-diff-del-fg)': change.status === 'deleted',
              'text-(--vc-diff-mod-fg)': change.status === 'modified',
            }">
              {{ change.status === 'created' ? 'A' : change.status === 'deleted' ? 'D' : 'M' }}
            </span>
            <span class="truncate text-(--vc-fg)" :class="{ 'line-through': change.reverted }">{{ path.name }}</span>
            <span v-if="change.addedLines" class="text-(--vc-diff-add-fg)">+{{ change.addedLines }}</span>
            <span v-if="change.removedLines" class="text-(--vc-diff-del-fg)">-{{ change.removedLines }}</span>
            <span v-if="change.reviewStatus === 'outdated'" class="text-(--vc-warn) shrink-0 font-sans" :title="t('diff.outdatedHint')">
              {{ t('diff.statusOutdated') }}
            </span>
            <span v-if="path.dir" class="hidden @[340px]:block flex-1 truncate text-(--vc-fg-faint)">{{ path.dir }}</span>
          </button>
          <button
            v-if="!collapsed && detail"
            type="button"
            class="p-1.5 rounded vc-hover cursor-pointer"
            :title="viewMode === 'unified' ? t('diff.splitView') : t('diff.unifiedView')"
            @click="viewMode = viewMode === 'unified' ? 'split' : 'unified'"
          >
            <component :is="viewMode === 'unified' ? Columns2 : Rows2" class="size-3.5" />
          </button>
          <button
            type="button"
            class="p-1.5 rounded vc-hover cursor-pointer"
            :title="t('changes.openDiffTitle')"
            @click="emit('openDiff')"
          >
            <ExternalLink class="size-3.5" />
          </button>
          <button
            v-if="fullscreen || (!collapsed && detail && overflowing)"
            ref="zoomButton"
            type="button"
            class="p-1.5 rounded vc-hover cursor-pointer text-(--vc-fg)"
            :title="fullscreen ? t('diff.exitFullscreen') : t('diff.fullscreen')"
            data-testid="diff-fullscreen"
            @click="toggleFullscreen"
          >
            <component :is="fullscreen ? Minimize2 : Maximize2" class="size-3.5" />
          </button>
        </div>
        <div
          ref="scroller"
          v-show="!collapsed"
          class="min-h-0 overflow-auto"
          :class="fullscreen ? 'flex-1' : 'max-h-[240px]'"
          data-testid="diff-scroll"
        >
          <DiffView
            v-if="detail"
            :detail="detail"
            :view-mode="viewMode"
            @overflow="overflowing = $event"
            @ask="onAsk"
          />
          <div v-else class="px-3 py-2 text-[11px] text-(--vc-fg-muted)">
            {{ t(detail === null ? 'diff.unavailable' : 'diff.loading') }}
          </div>
        </div>
      </div>
    </Teleport>
  </section>
</template>
