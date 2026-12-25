<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import {
  AlertTriangle,
  AtSign,
  Code2,
  FileText,
  Send,
  Square,
  X,
} from 'lucide-vue-next';
import type {
  AttachedContext,
  IdeContextState,
  ModelProfilePublic,
} from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import ModelPicker from './ModelPicker.vue';

const props = defineProps<{
  ideContext: IdeContextState;
  profiles: ModelProfilePublic[];
  activeProfileId: string | null;
  isRunning: boolean;
  hasActiveProfile: boolean;
}>();

const emit = defineEmits<{
  send: [text: string, context: AttachedContext];
  abort: [];
  profilesUpdated: [profiles: ModelProfilePublic[], activeProfileId: string | null];
  openSettings: [];
}>();

const draft = ref('');
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const includeActiveFile = ref(true);
const includeSelection = ref(false);
const includeDiagnostics = ref(false);
const extraFiles = ref<string[]>([]);

// @ File Picker state
const showFilePicker = ref(false);
const fileQuery = ref('');
const fileCandidates = ref<string[]>([]);
const activeCandidateIdx = ref(0);

const errorCount = computed(
  () => props.ideContext.diagnostics.filter((d) => d.severity === 'error').length,
);

// Auto-toggle selection chip when user selects code in editor
watch(
  () => props.ideContext.selection,
  (sel) => {
    includeSelection.value = Boolean(sel);
  },
);

function focusAndAttachSelection(): void {
  includeSelection.value = Boolean(props.ideContext.selection);
  textareaRef.value?.focus();
}

defineExpose({ focusAndAttachSelection });

function autoResize(): void {
  const el = textareaRef.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
}

async function openAtSearch(query: string): Promise<void> {
  fileQuery.value = query;
  showFilePicker.value = true;
  activeCandidateIdx.value = 0;
  try {
    const res = await rpc('ide:searchFiles', { query });
    fileCandidates.value = res.files.slice(0, 12);
  } catch {
    fileCandidates.value = [];
  }
}

function handleInput(): void {
  autoResize();
  const text = draft.value;
  const match = text.match(/(?:^|\s)@([^\s@]*)$/);
  if (match) {
    void openAtSearch(match[1]);
  } else {
    showFilePicker.value = false;
  }
}

function selectFileCandidate(file: string): void {
  if (!extraFiles.value.includes(file)) {
    extraFiles.value.push(file);
  }
  draft.value = draft.value.replace(/(?:^|\s)@([^\s@]*)$/, (m) => (m.startsWith(' ') ? ' ' : ''));
  showFilePicker.value = false;
  void nextTick(() => {
    autoResize();
    textareaRef.value?.focus();
  });
}

function removeExtraFile(file: string): void {
  extraFiles.value = extraFiles.value.filter((f) => f !== file);
}

function submit(): void {
  const text = draft.value.trim();
  if (!text || props.isRunning) {
    return;
  }
  const ctx: AttachedContext = {
    includeActiveFile: includeActiveFile.value && Boolean(props.ideContext.activeFile),
    includeSelection: includeSelection.value && Boolean(props.ideContext.selection),
    includeDiagnostics: includeDiagnostics.value && props.ideContext.diagnostics.length > 0,
    extraFiles: extraFiles.value.length > 0 ? [...extraFiles.value] : undefined,
  };
  emit('send', text, ctx);
  draft.value = '';
  extraFiles.value = [];
  includeDiagnostics.value = false;
  showFilePicker.value = false;
  void nextTick(autoResize);
}

function onKeydown(e: KeyboardEvent): void {
  if (showFilePicker.value && fileCandidates.value.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeCandidateIdx.value = (activeCandidateIdx.value + 1) % fileCandidates.value.length;
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeCandidateIdx.value =
        (activeCandidateIdx.value - 1 + fileCandidates.value.length) % fileCandidates.value.length;
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      selectFileCandidate(fileCandidates.value[activeCandidateIdx.value]);
      return;
    }
    if (e.key === 'Escape') {
      showFilePicker.value = false;
      return;
    }
  }

  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
}
</script>

<template>
  <div
    class="relative border-t px-2.5 pt-2 pb-2.5 shrink-0"
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg)' }"
  >
    <!-- @ File Autocomplete Popover -->
    <div
      v-if="showFilePicker && fileCandidates.length > 0"
      class="absolute left-2.5 right-2.5 bottom-full mb-1.5 max-h-48 overflow-y-auto rounded-md border shadow-xl p-1 z-20"
      :style="{ backgroundColor: 'var(--vc-bg-elevated)', borderColor: 'var(--vc-border)' }"
    >
      <div class="px-2 py-0.5 text-[10px] opacity-60">引用工作区文件</div>
      <button
        v-for="(file, idx) in fileCandidates"
        :key="file"
        type="button"
        class="w-full text-left px-2 py-1 rounded text-[11px] font-mono truncate cursor-pointer block"
        :style="
          idx === activeCandidateIdx
            ? { backgroundColor: 'var(--vc-accent)', color: 'var(--vc-accent-fg)' }
            : {}
        "
        @click="selectFileCandidate(file)"
      >
        {{ file }}
      </button>
    </div>

    <!-- IDE Context Chips -->
    <div class="flex flex-wrap items-center gap-1 mb-1.5">
      <button
        v-if="ideContext.activeFile"
        type="button"
        class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] border cursor-pointer max-w-[170px]"
        :style="
          includeActiveFile
            ? {
                borderColor: 'var(--vc-accent)',
                backgroundColor: 'rgba(37, 99, 235, 0.16)',
              }
            : { borderColor: 'var(--vc-border)', opacity: 0.55 }
        "
        title="点击切换是否将当前活跃文件带入对话"
        @click="includeActiveFile = !includeActiveFile"
      >
        <FileText class="w-3 h-3 shrink-0" />
        <span class="truncate">{{ ideContext.activeFile.relativePath.split('/').pop() }}</span>
      </button>

      <button
        v-if="ideContext.selection"
        type="button"
        class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] border cursor-pointer"
        :style="
          includeSelection
            ? {
                borderColor: 'var(--vc-accent)',
                backgroundColor: 'rgba(37, 99, 235, 0.2)',
              }
            : { borderColor: 'var(--vc-border)', opacity: 0.55 }
        "
        title="点击切换是否带入选中代码段"
        @click="includeSelection = !includeSelection"
      >
        <Code2 class="w-3 h-3 shrink-0" />
        <span>L{{ ideContext.selection.startLine }}-{{ ideContext.selection.endLine }}</span>
      </button>

      <button
        v-if="ideContext.diagnostics.length > 0"
        type="button"
        class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] border cursor-pointer"
        :style="
          includeDiagnostics
            ? {
                borderColor: 'var(--vc-danger)',
                backgroundColor: 'rgba(248, 113, 113, 0.18)',
                color: 'var(--vc-danger)',
              }
            : { borderColor: 'var(--vc-border)', opacity: 0.7 }
        "
        title="点击将当前文件的报错/警告带入对话"
        @click="includeDiagnostics = !includeDiagnostics"
      >
        <AlertTriangle class="w-3 h-3 shrink-0" />
        <span>{{ errorCount > 0 ? `${errorCount} 错误` : `${ideContext.diagnostics.length} 诊断` }}</span>
      </button>

      <span
        v-for="file in extraFiles"
        :key="file"
        class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] border max-w-[160px]"
        :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
      >
        <AtSign class="w-3 h-3 shrink-0 opacity-70" />
        <span class="truncate">{{ file.split('/').pop() }}</span>
        <button type="button" class="cursor-pointer opacity-70 hover:opacity-100" @click="removeExtraFile(file)">
          <X class="w-3 h-3" />
        </button>
      </span>
    </div>

    <!-- Input Box -->
    <div
      class="rounded-lg border px-2.5 pt-2 pb-1.5 space-y-1.5"
      :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
    >
      <textarea
        ref="textareaRef"
        v-model="draft"
        rows="1"
        class="w-full bg-transparent resize-none outline-none text-[13px] leading-5 max-h-40 block"
        :placeholder="
          hasActiveProfile
            ? '输入需求，@ 引用文件，Enter 发送…'
            : '请先配置 API Key 或切换可用模型…'
        "
        @input="handleInput"
        @keydown="onKeydown"
      />

      <!-- Bottom Action Bar: In-Chat Multi-Model Switcher + Send/Stop -->
      <div class="flex items-center justify-between gap-2 pt-0.5">
        <ModelPicker
          :profiles="profiles"
          :active-profile-id="activeProfileId"
          :disabled="isRunning"
          @profiles-updated="(p, active) => emit('profilesUpdated', p, active)"
          @open-settings="emit('openSettings')"
        />

        <button
          v-if="isRunning"
          type="button"
          class="p-1.5 rounded-md cursor-pointer shrink-0"
          :style="{ backgroundColor: 'var(--vc-danger)', color: '#fff' }"
          title="停止生成"
          @click="emit('abort')"
        >
          <Square class="w-3.5 h-3.5 fill-current" />
        </button>
        <button
          v-else
          type="button"
          class="p-1.5 rounded-md cursor-pointer shrink-0 disabled:opacity-40"
          :style="{ backgroundColor: 'var(--vc-accent)', color: 'var(--vc-accent-fg)' }"
          :disabled="!draft.trim() || !hasActiveProfile"
          title="发送 (Enter)"
          @click="submit"
        >
          <Send class="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  </div>
</template>
