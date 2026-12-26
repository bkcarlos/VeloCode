<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  AlertTriangle,
  ArrowUp,
  AtSign,
  Brain,
  Check,
  Code2,
  Eye,
  FileText,
  ImagePlus,
  ListPlus,
  Navigation,
  Play,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Slash,
  Square,
  X,
} from 'lucide-vue-next';
import type {
  ApprovalMode,
  AttachedContext,
  CanonicalApprovalMode,
  IdeContextState,
  ImageAttachment,
  ModelProfilePublic,
  ReasoningEffort,
} from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';
import { ACCEPTED_IMAGE_TYPES, attachmentSrc, fileToAttachment } from '../utils/images';
import ModelPicker from './ModelPicker.vue';

const { t } = useI18n();

const props = defineProps<{
  ideContext: IdeContextState;
  profiles: ModelProfilePublic[];
  activeProfileId: string | null;
  approvalMode: ApprovalMode;
  reasoningEffort: ReasoningEffort;
  activeModelSupportsReasoning: boolean;
  activeModelSupportsVision?: boolean;
  isRunning: boolean;
  hasActiveProfile: boolean;
}>();

const emit = defineEmits<{
  send: [text: string, context: AttachedContext, images?: ImageAttachment[]];
  steer: [text: string, context: AttachedContext];
  abort: [];
  toggleApprovalMode: [];
  changeApprovalMode: [mode: CanonicalApprovalMode];
  changeReasoningEffort: [effort: ReasoningEffort];
  slashCommand: [cmd: string, arg?: string];
  profilesUpdated: [profiles: ModelProfilePublic[], activeProfileId: string | null];
  openSettings: [];
}>();

const showReasoningMenu = ref(false);
const reasoningMenuRef = ref<HTMLElement | null>(null);
const showModeMenu = ref(false);
const modeMenuRef = ref<HTMLElement | null>(null);

const canonicalMode = computed<CanonicalApprovalMode>(() => {
  if (props.approvalMode === 'plan') return 'plan';
  if (props.approvalMode === 'default') return 'default';
  if (props.approvalMode === 'strict' || props.approvalMode === 'strict-confirm') return 'strict';
  return 'accept-edits';
});

const modeOptions = computed<Array<{ value: CanonicalApprovalMode; label: string; desc: string }>>(() => [
  { value: 'plan', label: t('composer.modePlanLabel'), desc: t('composer.modePlanDesc') },
  { value: 'default', label: t('composer.modeDefaultLabel'), desc: t('composer.modeDefaultDesc') },
  { value: 'accept-edits', label: t('composer.modeAcceptEditsLabel'), desc: t('composer.modeAcceptEditsDesc') },
  { value: 'strict', label: t('composer.modeStrictLabel'), desc: t('composer.modeStrictDesc') },
]);

const activeModeMeta = computed(
  () => modeOptions.value.find((o) => o.value === canonicalMode.value) ?? modeOptions.value[2],
);

function selectApprovalMode(mode: CanonicalApprovalMode): void {
  showModeMenu.value = false;
  if (mode !== canonicalMode.value) {
    emit('changeApprovalMode', mode);
  }
}

const reasoningOptions = computed<Array<{ value: ReasoningEffort; label: string }>>(() => [
  { value: 'off', label: t('reasoning.off') },
  { value: 'low', label: t('reasoning.low') },
  { value: 'medium', label: t('reasoning.medium') },
  { value: 'high', label: t('reasoning.high') },
]);

const activeReasoningLabel = computed(() => {
  const match = reasoningOptions.value.find((o) => o.value === props.reasoningEffort);
  return match?.label ?? props.reasoningEffort;
});

function selectReasoningEffort(effort: ReasoningEffort): void {
  showReasoningMenu.value = false;
  if (effort !== props.reasoningEffort) {
    emit('changeReasoningEffort', effort);
  }
}

function handleDocumentClick(e: MouseEvent): void {
  if (
    showReasoningMenu.value &&
    reasoningMenuRef.value &&
    !reasoningMenuRef.value.contains(e.target as Node)
  ) {
    showReasoningMenu.value = false;
  }
  if (
    showModeMenu.value &&
    modeMenuRef.value &&
    !modeMenuRef.value.contains(e.target as Node)
  ) {
    showModeMenu.value = false;
  }
}

onMounted(() => {
  document.addEventListener('click', handleDocumentClick);
});

onUnmounted(() => {
  document.removeEventListener('click', handleDocumentClick);
});

interface SlashCommandItem {
  cmd: string;
  label: string;
  desc: string;
}

const slashCommands = computed<SlashCommandItem[]>(() => [
  { cmd: 'compact', label: '/compact', desc: t('composer.slashCompactDesc') },
  { cmd: 'new', label: '/new', desc: t('composer.slashNewDesc') },
  { cmd: 'fork', label: '/fork', desc: t('composer.slashForkDesc') },
  { cmd: 'mode', label: '/mode', desc: t('composer.slashModeDesc') },
  { cmd: 'lang', label: '/lang', desc: t('composer.slashLangDesc') },
  { cmd: 'memory', label: '/memory', desc: t('composer.slashMemoryDesc') },
  { cmd: 'mcp', label: '/mcp', desc: t('composer.slashMcpDesc') },
  { cmd: 'settings', label: '/settings', desc: t('composer.slashSettingsDesc') },
]);

const draft = ref('');
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const includeActiveFile = ref(true);
const includeSelection = ref(false);
const includeDiagnostics = ref(false);
const extraFiles = ref<string[]>([]);

// REQ-10: image attachments (paste / drag & drop / file picker)
const images = ref<ImageAttachment[]>([]);
const imageError = ref<string | null>(null);
const dragActive = ref(false);
const fileInputRef = ref<HTMLInputElement | null>(null);

async function addImageFiles(files: File[]): Promise<void> {
  imageError.value = null;
  for (const file of files) {
    if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) continue;
    if (images.value.length >= 10) {
      imageError.value = t('composer.imageLimit');
      break;
    }
    try {
      images.value.push(await fileToAttachment(file));
    } catch (err) {
      imageError.value = err instanceof Error ? err.message : String(err);
    }
  }
}

function onPaste(e: ClipboardEvent): void {
  const files = Array.from(e.clipboardData?.items ?? [])
    .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
    .map((it) => it.getAsFile())
    .filter((f): f is File => Boolean(f));
  if (files.length > 0) {
    e.preventDefault();
    void addImageFiles(files);
  }
}

function onDragOver(e: DragEvent): void {
  if (Array.from(e.dataTransfer?.items ?? []).some((it) => it.kind === 'file')) {
    e.preventDefault();
    dragActive.value = true;
  }
}

function onDrop(e: DragEvent): void {
  dragActive.value = false;
  const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'));
  if (files.length > 0) {
    e.preventDefault();
    void addImageFiles(files);
  }
}

function onFilePicked(e: Event): void {
  const input = e.target as HTMLInputElement;
  void addImageFiles(Array.from(input.files ?? []));
  input.value = '';
}

function removeImage(id: string): void {
  images.value = images.value.filter((img) => img.id !== id);
}

// @ File Picker state
const showFilePicker = ref(false);
const fileCandidates = ref<string[]>([]);
const activeCandidateIdx = ref(0);

// / Slash Command Menu state
const showSlashMenu = ref(false);
const slashQuery = ref('');
const activeSlashIdx = ref(0);

const filteredSlashCommands = computed(() => {
  const q = slashQuery.value.trim().toLowerCase();
  if (!q) return slashCommands.value;
  return slashCommands.value.filter(
    (c) => c.cmd.includes(q) || c.desc.toLowerCase().includes(q),
  );
});

const errorCount = computed(
  () => props.ideContext.diagnostics.filter((d) => d.severity === 'error').length,
);

const hasAnyContextChips = computed(
  () =>
    Boolean(props.ideContext.activeFile) ||
    Boolean(props.ideContext.selection) ||
    props.ideContext.diagnostics.length > 0 ||
    extraFiles.value.length > 0,
);

// Auto-toggle selection chip when user selects code in editor
watch(
  () => props.ideContext.selection,
  (sel) => {
    includeSelection.value = Boolean(sel);
  },
);

function focusInput(): void {
  textareaRef.value?.focus();
}

function focusAndAttachSelection(): void {
  includeSelection.value = Boolean(props.ideContext.selection);
  textareaRef.value?.focus();
}

/** Back-fills the input (e.g. when a queued message is removed) without clobbering an existing draft. */
function setDraft(text: string): void {
  const current = draft.value.trim();
  draft.value = current ? `${text}\n${draft.value}` : text;
  void nextTick(() => {
    autoResize();
    const el = textareaRef.value;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  });
}

defineExpose({ focusAndAttachSelection, focusInput, setDraft });

function autoResize(): void {
  const el = textareaRef.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
}

function splitFilePath(relPath: string): { name: string; dir: string } {
  const clean = relPath.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  if (idx === -1) return { name: clean, dir: '' };
  return { name: clean.slice(idx + 1), dir: clean.slice(0, idx) };
}

async function openAtSearch(query: string): Promise<void> {
  showSlashMenu.value = false;
  showFilePicker.value = true;
  activeCandidateIdx.value = 0;
  try {
    const res = await rpc('ide:searchFiles', { query });
    fileCandidates.value = res.files.slice(0, 12);
  } catch {
    fileCandidates.value = [];
  }
}

function triggerAtPicker(): void {
  if (!draft.value.endsWith('@')) {
    const sep = draft.value.length > 0 && !/\s$/.test(draft.value) ? ' ' : '';
    draft.value += `${sep}@`;
  }
  void openAtSearch('');
  void nextTick(() => {
    autoResize();
    textareaRef.value?.focus();
  });
}

function handleInput(): void {
  autoResize();
  const text = draft.value;

  // Slash command detection at start of input
  const slashMatch = text.match(/^\/([a-zA-Z]*)$/);
  if (slashMatch) {
    showFilePicker.value = false;
    slashQuery.value = slashMatch[1];
    showSlashMenu.value = true;
    activeSlashIdx.value = 0;
    return;
  }
  showSlashMenu.value = false;

  // @ file mention detection
  const atMatch = text.match(/(?:^|\s)@([^\s@]*)$/);
  if (atMatch) {
    void openAtSearch(atMatch[1]);
  } else {
    showFilePicker.value = false;
  }
}

function selectSlashCommand(item: SlashCommandItem): void {
  draft.value = '';
  showSlashMenu.value = false;
  emit('slashCommand', item.cmd);
  void nextTick(() => {
    autoResize();
    textareaRef.value?.focus();
  });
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

function submit(mode: 'send' | 'steer' = 'send'): void {
  const text = draft.value.trim();
  if (!text && images.value.length === 0) return;

  // Direct slash command execution on Enter (supports optional arguments like `/compact focus on auth`)
  if (text.startsWith('/')) {
    const match = text.match(/^\/([a-zA-Z]+)(?:\s+([\s\S]+))?$/);
    if (match) {
      const cmdName = match[1].toLowerCase();
      const cmdArg = match[2]?.trim() || undefined;
      const matched = slashCommands.value.find(
        (c) =>
          c.cmd === cmdName ||
          (cmdName === 'clear' && c.cmd === 'new') ||
          (cmdName === 'language' && c.cmd === 'lang'),
      );
      if (matched) {
        draft.value = '';
        showSlashMenu.value = false;
        emit('slashCommand', matched.cmd, cmdArg);
        void nextTick(() => {
          autoResize();
          textareaRef.value?.focus();
        });
        return;
      }
    }
  }

  if (!props.hasActiveProfile) {
    return;
  }
  const ctx: AttachedContext = {
    includeActiveFile: includeActiveFile.value && Boolean(props.ideContext.activeFile),
    includeSelection: includeSelection.value && Boolean(props.ideContext.selection),
    includeDiagnostics: includeDiagnostics.value && props.ideContext.diagnostics.length > 0,
    extraFiles: extraFiles.value.length > 0 ? [...extraFiles.value] : undefined,
  };
  if (mode === 'steer' && props.isRunning) {
    emit('steer', text, ctx);
  } else {
    emit('send', text, ctx, images.value.length > 0 ? [...images.value] : undefined);
    images.value = [];
    imageError.value = null;
  }
  draft.value = '';
  extraFiles.value = [];
  includeDiagnostics.value = false;
  showFilePicker.value = false;
  showSlashMenu.value = false;
  void nextTick(autoResize);
}

function onKeydown(e: KeyboardEvent): void {
  if (showSlashMenu.value && filteredSlashCommands.value.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeSlashIdx.value = (activeSlashIdx.value + 1) % filteredSlashCommands.value.length;
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeSlashIdx.value =
        (activeSlashIdx.value - 1 + filteredSlashCommands.value.length) %
        filteredSlashCommands.value.length;
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      selectSlashCommand(filteredSlashCommands.value[activeSlashIdx.value]);
      return;
    }
    if (e.key === 'Escape') {
      showSlashMenu.value = false;
      return;
    }
  }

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
    // While running: Enter queues a follow-up, Cmd/Ctrl+Enter steers the running turn in real time
    submit(props.isRunning && (e.metaKey || e.ctrlKey) ? 'steer' : 'send');
  }
}
</script>

<template>
  <div
    class="relative px-3 pt-1.5 pb-3 shrink-0"
    :style="{ backgroundColor: 'var(--vc-bg)' }"
  >
    <!-- / Slash Commands Popover -->
    <div
      v-if="showSlashMenu && filteredSlashCommands.length > 0"
      class="absolute left-3 right-3 bottom-full mb-1.5 rounded-lg border shadow-2xl p-1 z-20"
      :style="{ backgroundColor: 'var(--vc-bg-elevated)', borderColor: 'var(--vc-border)' }"
    >
      <div
        class="px-2 py-1 text-[10px] font-medium flex items-center gap-1"
        :style="{ color: 'var(--vc-fg-muted)' }"
      >
        <Slash class="w-3 h-3" />
        <span>{{ t('composer.slashHeader') }}</span>
      </div>
      <button
        v-for="(item, idx) in filteredSlashCommands"
        :key="item.cmd"
        type="button"
        class="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-xs text-left cursor-pointer vc-hover"
        :style="
          idx === activeSlashIdx
            ? { backgroundColor: 'var(--vc-bg-selected)' }
            : {}
        "
        @click="selectSlashCommand(item)"
      >
        <span class="font-mono font-medium" :style="{ color: 'var(--vc-brand)' }">
          {{ item.label }}
        </span>
        <span class="text-[11px] truncate" :style="{ color: 'var(--vc-fg-muted)' }">
          {{ item.desc }}
        </span>
      </button>
    </div>

    <!-- @ File Autocomplete Popover -->
    <div
      v-if="showFilePicker && fileCandidates.length > 0"
      class="absolute left-3 right-3 bottom-full mb-1.5 max-h-52 overflow-y-auto rounded-lg border shadow-2xl p-1 z-20"
      :style="{ backgroundColor: 'var(--vc-bg-elevated)', borderColor: 'var(--vc-border)' }"
    >
      <div class="px-2 py-1 text-[10px] font-medium" :style="{ color: 'var(--vc-fg-muted)' }">
        {{ t('composer.atHeader') }}
      </div>
      <button
        v-for="(file, idx) in fileCandidates"
        :key="file"
        type="button"
        class="w-full flex items-baseline gap-1.5 text-left px-2 py-1.5 rounded-md text-[11.5px] font-mono cursor-pointer vc-hover"
        :style="
          idx === activeCandidateIdx
            ? { backgroundColor: 'var(--vc-bg-selected)' }
            : {}
        "
        @click="selectFileCandidate(file)"
      >
        <span class="font-medium shrink-0" :style="{ color: 'var(--vc-fg)' }">
          {{ splitFilePath(file).name }}
        </span>
        <span
          v-if="splitFilePath(file).dir"
          class="text-[10.5px] truncate"
          :style="{ color: 'var(--vc-fg-faint)' }"
        >
          {{ splitFilePath(file).dir }}
        </span>
      </button>
    </div>

    <!-- Claude Code Unified Rounded Composer Card -->
    <div
      class="vc-composer-shell rounded-xl overflow-visible"
      :style="dragActive ? { outline: '1px dashed var(--vc-brand)', outlineOffset: '2px' } : {}"
      @dragover="onDragOver"
      @dragleave="dragActive = false"
      @drop="onDrop"
    >
      <!-- REQ-10: attached image thumbnails -->
      <div v-if="images.length > 0 || imageError" class="px-2.5 pt-2 space-y-1">
        <div v-if="images.length > 0" class="flex flex-wrap gap-1.5">
          <div
            v-for="img in images"
            :key="img.id"
            class="relative w-12 h-12 rounded-md border overflow-hidden group"
            :style="{ borderColor: 'var(--vc-border)' }"
            :title="`${img.name ?? ''} ${img.width ?? ''}×${img.height ?? ''}`"
            data-testid="composer-image"
          >
            <img :src="attachmentSrc(img)" :alt="img.name" class="w-full h-full object-cover" />
            <button
              type="button"
              class="absolute top-0 right-0 p-0.5 rounded-bl bg-black/60 text-white opacity-0 group-hover:opacity-100 cursor-pointer"
              :title="t('composer.removeImage')"
              @click="removeImage(img.id)"
            >
              <X class="w-3 h-3" />
            </button>
          </div>
        </div>
        <div
          v-if="images.length > 0 && activeModelSupportsVision === false"
          class="flex items-center gap-1 text-[10.5px]"
          :style="{ color: 'var(--vc-warn)' }"
        >
          <AlertTriangle class="w-3 h-3 shrink-0" />
          <span>{{ t('composer.visionUnsupported') }}</span>
        </div>
        <div v-if="imageError" class="text-[10.5px]" :style="{ color: 'var(--vc-danger)' }">{{ imageError }}</div>
      </div>
      <!-- Context Chips Bar (compact, docked inside top of composer) -->
      <div
        v-if="hasAnyContextChips"
        class="flex flex-wrap items-center gap-1 px-2.5 pt-2 pb-1"
      >
        <button
          v-if="ideContext.activeFile"
          type="button"
          class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] border cursor-pointer max-w-[175px] transition-opacity"
          :style="
            includeActiveFile
              ? {
                  borderColor: 'var(--vc-brand-border)',
                  backgroundColor: 'var(--vc-brand-soft)',
                  color: 'var(--vc-fg)',
                }
              : {
                  borderColor: 'var(--vc-border-subtle)',
                  color: 'var(--vc-fg-muted)',
                  opacity: 0.6,
                }
          "
          :title="t('composer.toggleActiveFileTitle')"
          @click="includeActiveFile = !includeActiveFile"
        >
          <FileText class="w-3 h-3 shrink-0 opacity-80" />
          <span class="truncate font-mono text-[10.5px]">
            {{ ideContext.activeFile.relativePath.split('/').pop() }}
          </span>
        </button>

        <button
          v-if="ideContext.selection"
          type="button"
          class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] border cursor-pointer transition-opacity"
          :style="
            includeSelection
              ? {
                  borderColor: 'var(--vc-brand-border)',
                  backgroundColor: 'var(--vc-brand-soft)',
                  color: 'var(--vc-fg)',
                }
              : {
                  borderColor: 'var(--vc-border-subtle)',
                  color: 'var(--vc-fg-muted)',
                  opacity: 0.6,
                }
          "
          :title="t('composer.toggleSelectionTitle')"
          @click="includeSelection = !includeSelection"
        >
          <Code2 class="w-3 h-3 shrink-0" />
          <span class="font-mono text-[10.5px] truncate max-w-[200px]" :title="ideContext.selection.relativePath">
            {{
              ideContext.selection.symbolName
                ? `${ideContext.selection.symbolName} · L${ideContext.selection.startLine}-${ideContext.selection.endLine}`
                : `L${ideContext.selection.startLine}-${ideContext.selection.endLine}`
            }}
          </span>
        </button>

        <button
          v-if="ideContext.diagnostics.length > 0"
          type="button"
          class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] border cursor-pointer"
          :style="
            includeDiagnostics
              ? {
                  borderColor: 'var(--vc-danger)',
                  backgroundColor: 'var(--vc-danger-soft)',
                  color: 'var(--vc-danger)',
                }
              : {
                  borderColor: 'var(--vc-border-subtle)',
                  color: 'var(--vc-fg-muted)',
                }
          "
          :title="t('composer.toggleDiagnosticsTitle')"
          @click="includeDiagnostics = !includeDiagnostics"
        >
          <AlertTriangle class="w-3 h-3 shrink-0" />
          <span>
            {{
              errorCount > 0
                ? t('composer.errorsCount', { count: errorCount })
                : t('composer.diagnosticsCount', { count: ideContext.diagnostics.length })
            }}
          </span>
        </button>

        <span
          v-for="file in extraFiles"
          :key="file"
          class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] border max-w-[165px]"
          :style="{
            borderColor: 'var(--vc-border)',
            backgroundColor: 'var(--vc-bg-elevated)',
          }"
        >
          <AtSign class="w-3 h-3 shrink-0 opacity-65" />
          <span class="truncate font-mono text-[10.5px]">{{ file.split('/').pop() }}</span>
          <button
            type="button"
            class="cursor-pointer opacity-60 hover:opacity-100"
            @click="removeExtraFile(file)"
          >
            <X class="w-3 h-3" />
          </button>
        </span>
      </div>

      <!-- Plan Mode Read-Only Banner (REQ-16) -->
      <div
        v-if="canonicalMode === 'plan'"
        class="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b text-[11px]"
        :style="{
          borderColor: 'var(--vc-border-subtle)',
          backgroundColor: 'var(--vc-brand-soft)',
          color: 'var(--vc-fg)',
        }"
      >
        <span class="inline-flex items-center gap-1.5 min-w-0">
          <Eye class="w-3.5 h-3.5 shrink-0" :style="{ color: 'var(--vc-brand)' }" />
          <span class="truncate">{{ t('composer.planBannerText') }}</span>
        </span>
        <button
          type="button"
          class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] font-medium cursor-pointer shrink-0 transition-opacity hover:opacity-90"
          :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
          @click="selectApprovalMode('accept-edits')"
        >
          <Play class="w-3 h-3" />
          <span>{{ t('composer.planApproveCta') }}</span>
        </button>
      </div>

      <div
        v-if="profiles.some(p => p.id === activeProfileId && p.planEnabled)"
        class="flex items-center justify-between gap-2 px-3 pt-1.5 text-[11px]"
      >
        <span class="opacity-75">{{ t('settings.usingChatGPTPlan') }}</span>
        <button type="button" class="underline cursor-pointer" @click="rpc('profile:manageChatGPTUsage')">
          {{ t('settings.manageUsage') }}
        </button>
      </div>

      <!-- Prompt Textarea -->
      <div class="px-3" :class="hasAnyContextChips ? 'pt-1 pb-1' : 'pt-2.5 pb-1'">
        <textarea
          ref="textareaRef"
          v-model="draft"
          rows="2"
          class="w-full bg-transparent resize-none outline-none text-[13px] leading-5 max-h-44 block"
          :placeholder="
            !hasActiveProfile
              ? t('composer.placeholderNoProfile')
              : isRunning
                ? t('composer.placeholderRunning')
                : t('composer.placeholderReady')
          "
          @input="handleInput"
          @keydown="onKeydown"
          @paste="onPaste"
        />
      </div>

      <!-- Bottom Control Toolbar (Claude Code Mode Switcher + Model Picker + @ + Send) -->
      <div class="flex items-center justify-between gap-1.5 px-2 pb-2 pt-0.5">
        <div class="flex items-center gap-1 min-w-0 flex-1">
          <!-- 4-Tier Permission Mode Selector (REQ-16) -->
          <div ref="modeMenuRef" class="relative shrink-0">
            <button
              type="button"
              class="inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[11px] vc-hover cursor-pointer select-none"
              :style="{
                color:
                  canonicalMode === 'plan'
                    ? 'var(--vc-brand)'
                    : canonicalMode === 'strict'
                      ? 'var(--vc-warn)'
                      : 'var(--vc-fg-muted)',
              }"
              :title="`${activeModeMeta.label}: ${activeModeMeta.desc}`"
              @click.stop="showModeMenu = !showModeMenu"
            >
              <Eye v-if="canonicalMode === 'plan'" class="w-3.5 h-3.5 shrink-0" />
              <ShieldAlert v-else-if="canonicalMode === 'strict'" class="w-3.5 h-3.5 shrink-0" />
              <ShieldCheck
                v-else-if="canonicalMode === 'accept-edits'"
                class="w-3.5 h-3.5 shrink-0"
                :style="{ color: 'var(--vc-success)' }"
              />
              <Shield v-else class="w-3.5 h-3.5 shrink-0" />
              <span class="truncate font-medium">{{ activeModeMeta.label }}</span>
            </button>

            <div
              v-if="showModeMenu"
              class="absolute left-0 bottom-full mb-1.5 w-64 rounded-lg border shadow-2xl p-1 z-30"
              :style="{ backgroundColor: 'var(--vc-bg-elevated)', borderColor: 'var(--vc-border)' }"
            >
              <div class="px-2 py-1 text-[10px] font-medium" :style="{ color: 'var(--vc-fg-muted)' }">
                {{ t('composer.modeMenuTitle') }}
              </div>
              <button
                v-for="opt in modeOptions"
                :key="opt.value"
                type="button"
                class="w-full flex items-start justify-between gap-2 px-2 py-1.5 rounded-md text-left cursor-pointer vc-hover"
                :style="
                  canonicalMode === opt.value
                    ? { backgroundColor: 'var(--vc-bg-selected)', color: 'var(--vc-fg)' }
                    : { color: 'var(--vc-fg-muted)' }
                "
                @click="selectApprovalMode(opt.value)"
              >
                <div class="min-w-0 flex-1">
                  <div class="text-[11.5px] font-medium" :style="{ color: 'var(--vc-fg)' }">
                    {{ opt.label }}
                  </div>
                  <div class="text-[10px] leading-snug opacity-80">{{ opt.desc }}</div>
                </div>
                <Check
                  v-if="canonicalMode === opt.value"
                  class="w-3.5 h-3.5 shrink-0 mt-0.5"
                  :style="{ color: 'var(--vc-brand)' }"
                />
              </button>
            </div>
          </div>

          <span class="opacity-25 text-[10px] select-none">|</span>

          <!-- In-Chat Model Picker -->
          <ModelPicker
            :profiles="profiles"
            :active-profile-id="activeProfileId"
            :disabled="isRunning"
            @profiles-updated="(p, active) => emit('profilesUpdated', p, active)"
            @open-settings="emit('openSettings')"
          />

          <span class="opacity-25 text-[10px] select-none">|</span>

          <!-- Reasoning Effort Quick Selector -->
          <div ref="reasoningMenuRef" class="relative shrink-0">
            <button
              type="button"
              class="inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[11px] vc-hover cursor-pointer select-none"
              :style="{
                color:
                  reasoningEffort !== 'off' && activeModelSupportsReasoning
                    ? 'var(--vc-brand)'
                    : 'var(--vc-fg-muted)',
                opacity: !activeModelSupportsReasoning && reasoningEffort !== 'off' ? 0.65 : 1,
              }"
              :title="
                activeModelSupportsReasoning
                  ? t('reasoning.tooltip', { level: activeReasoningLabel })
                  : t('reasoning.unsupportedHint')
              "
              :disabled="isRunning"
              @click.stop="showReasoningMenu = !showReasoningMenu"
            >
              <Brain class="w-3.5 h-3.5 shrink-0" />
              <span class="text-[10.5px] font-medium">{{ activeReasoningLabel }}</span>
            </button>

            <div
              v-if="showReasoningMenu"
              class="absolute left-0 bottom-full mb-1.5 w-44 rounded-lg border shadow-2xl p-1 z-30"
              :style="{ backgroundColor: 'var(--vc-bg-elevated)', borderColor: 'var(--vc-border)' }"
            >
              <div class="px-2 py-1 text-[10px] font-medium" :style="{ color: 'var(--vc-fg-muted)' }">
                {{ t('reasoning.menuTitle') }}
              </div>
              <button
                v-for="opt in reasoningOptions"
                :key="opt.value"
                type="button"
                class="w-full flex items-center justify-between px-2 py-1.5 rounded-md text-[11.5px] text-left cursor-pointer vc-hover"
                :style="
                  reasoningEffort === opt.value
                    ? { backgroundColor: 'var(--vc-bg-selected)', color: 'var(--vc-fg)' }
                    : { color: 'var(--vc-fg-muted)' }
                "
                @click="selectReasoningEffort(opt.value)"
              >
                <span>{{ opt.label }}</span>
                <Check
                  v-if="reasoningEffort === opt.value"
                  class="w-3 h-3"
                  :style="{ color: 'var(--vc-brand)' }"
                />
              </button>
              <div
                v-if="!activeModelSupportsReasoning"
                class="px-2 py-1 text-[10px] leading-snug border-t mt-1"
                :style="{ borderColor: 'var(--vc-border-subtle)', color: 'var(--vc-fg-faint)' }"
              >
                {{ t('reasoning.unsupportedHint') }}
              </div>
            </div>
          </div>
        </div>

        <div class="flex items-center gap-1 shrink-0">
          <!-- REQ-10: attach images -->
          <button
            type="button"
            class="p-1.5 rounded-md vc-hover cursor-pointer opacity-65 hover:opacity-100"
            :title="t('composer.attachImage')"
            data-testid="composer-attach-image"
            @click="fileInputRef?.click()"
          >
            <ImagePlus class="w-3.5 h-3.5" />
          </button>
          <input
            ref="fileInputRef"
            type="file"
            class="hidden"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            @change="onFilePicked"
          />

          <!-- Quick @ File Mention Trigger -->
          <button
            type="button"
            class="p-1.5 rounded-md vc-hover cursor-pointer opacity-65 hover:opacity-100"
            :title="t('composer.atButtonTitle')"
            @click="triggerAtPicker"
          >
            <AtSign class="w-3.5 h-3.5" />
          </button>

          <!-- Running: Steer (Cmd/Ctrl+Enter) + Queue (Enter) + Stop -->
          <template v-if="isRunning">
            <button
              type="button"
              class="h-7 px-1.5 rounded-lg flex items-center gap-1 cursor-pointer shrink-0 border text-[11px] transition-opacity disabled:opacity-35"
              :style="{ borderColor: 'var(--vc-brand-border)', color: 'var(--vc-brand)' }"
              :disabled="!draft.trim() || draft.trim().startsWith('/') || !hasActiveProfile"
              :title="t('composer.steerTitle')"
              data-testid="composer-steer"
              @click="submit('steer')"
            >
              <Navigation class="w-3 h-3" />
              <span>{{ t('composer.steerLabel') }}</span>
            </button>
            <button
              type="button"
              class="w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer shrink-0 transition-opacity disabled:opacity-35"
              :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
              :disabled="(!draft.trim() && images.length === 0) || (!draft.trim().startsWith('/') && !hasActiveProfile)"
              :title="t('composer.queueTitle')"
              data-testid="composer-queue"
              @click="submit('send')"
            >
              <ListPlus class="w-4 h-4" />
            </button>
            <button
              type="button"
              class="w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer shrink-0 transition-opacity hover:opacity-90"
              :style="{ backgroundColor: 'var(--vc-danger)', color: '#ffffff' }"
              :title="t('composer.stopTitle')"
              @click="emit('abort')"
            >
              <Square class="w-3 h-3 fill-current" />
            </button>
          </template>
          <button
            v-else
            type="button"
            class="w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer shrink-0 transition-opacity disabled:opacity-35"
            :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
            :disabled="(!draft.trim() && images.length === 0) || (!draft.trim().startsWith('/') && !hasActiveProfile)"
            :title="t('composer.sendTitle')"
            @click="submit('send')"
          >
            <ArrowUp class="w-4 h-4 stroke-[2.25]" />
          </button>
        </div>
      </div>
      <div
        v-if="isRunning"
        class="px-3 pb-1.5 -mt-1 text-[10px] select-none"
        :style="{ color: 'var(--vc-fg-faint)' }"
      >
        {{ t('composer.runningHint') }}
      </div>
    </div>
  </div>
</template>
