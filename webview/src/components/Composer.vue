<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  AlertTriangle,
  ArrowUp,
  AtSign,
  Brain,
  Check,
  ChevronUp,
  ListChecks,
  Code2,
  Eye,
  FileText,
  ImagePlus,
  ListPlus,
  Navigation,
  Play,
  Hand,
  ShieldCheck,
  ShieldOff,
  Ban,
  Plus,
  ScrollText,
  SquareSlash,
  Square,
  X,
} from 'lucide-vue-next';
import { useApprovalModes } from '../useApprovalModes';
import { modeCycle, normalizeApprovalMode } from '@shared/approvalModes';
import type {
  ApprovalMode,
  AttachedContext,
  BackgroundProcessInfo,
  CanonicalApprovalMode,
  IdeContextState,
  ImageAttachment,
  ModelProfilePublic,
  ReasoningEffort,
} from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';
import { ACCEPTED_IMAGE_TYPES, attachmentSrc, fileToAttachment } from '../utils/images';
import BackgroundProcessPanel from './BackgroundProcessPanel.vue';
import ModelPicker from './ModelPicker.vue';

const { t } = useI18n();

const props = defineProps<{
  processes: BackgroundProcessInfo[];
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
  sendLogs: [info: BackgroundProcessInfo];
  error: [message: string];
  toggleApprovalMode: [];
  changeApprovalMode: [mode: CanonicalApprovalMode];
  changeReasoningEffort: [effort: ReasoningEffort];
  slashCommand: [cmd: string, arg?: string];
  profilesUpdated: [profiles: ModelProfilePublic[], activeProfileId: string | null];
  openSettings: [];
}>();

type Menu = 'tasks' | 'attach' | 'commands' | 'slash' | 'files' | 'model' | 'reasoning' | 'mode';
const menu = ref<Menu | null>(null);
const runningTasks = computed(() => props.processes.filter(p => p.status === 'running').length);
const failedTasks = computed(() => props.processes.filter(p => p.status === 'failed').length);
const taskSummary = computed(() => {
  const summary = t('bg.summary', { running: runningTasks.value, total: props.processes.length });
  return failedTasks.value ? `${summary} · ${t('bg.failedCount', { count: failedTasks.value })}` : summary;
});
watch(() => props.processes.length, count => {
  if (!count && menu.value === 'tasks') menu.value = null;
});
const composerRef = ref<HTMLElement | null>(null);
const filterRef = ref<HTMLInputElement | null>(null);
const modeIcons = {
  default: Hand, acceptEdits: Code2, plan: ScrollText, auto: ShieldCheck,
  dontAsk: Ban, bypassPermissions: ShieldOff,
};

function toggleMenu(name: Menu): void {
  menu.value = menu.value === name ? null : name;
  if (menu.value === 'commands') {
    slashQuery.value = '';
    activeSlashIdx.value = 0;
    void nextTick(() => filterRef.value?.focus());
  }
}

const canonicalMode = computed(() => normalizeApprovalMode(props.approvalMode));
const allModes = useApprovalModes();
const modeOptions = computed(() => allModes.value.filter(o => modeCycle.includes(o.value)));
const activeModeMeta = computed(() => allModes.value.find(o => o.value === canonicalMode.value) ?? allModes.value[0]);

function selectApprovalMode(mode: CanonicalApprovalMode): void {
  menu.value = null;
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
  menu.value = null;
  if (effort !== props.reasoningEffort) {
    emit('changeReasoningEffort', effort);
  }
}

function dismissOutside(e: PointerEvent): void {
  if (!composerRef.value?.contains(e.target as Node)) menu.value = null;
}

onMounted(() => document.addEventListener('pointerdown', dismissOutside, true));
onUnmounted(() => document.removeEventListener('pointerdown', dismissOutside, true));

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
const fileCandidates = ref<string[]>([]);
const activeCandidateIdx = ref(0);

// / Slash Command Menu state
const showSlashMenu = computed(() => menu.value === 'slash' || menu.value === 'commands');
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
  menu.value = 'files';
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
    slashQuery.value = slashMatch[1];
    menu.value = 'slash';
    activeSlashIdx.value = 0;
    return;
  }

  // @ file mention detection
  const atMatch = text.match(/(?:^|\s)@([^\s@]*)$/);
  if (atMatch) {
    void openAtSearch(atMatch[1]);
  } else {
    menu.value = null;
  }
}

function selectSlashCommand(item: SlashCommandItem): void {
  if (menu.value === 'slash' && /^\/[a-zA-Z]*$/.test(draft.value)) draft.value = '';
  menu.value = null;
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
  menu.value = null;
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
        menu.value = null;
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
  menu.value = null;
  void nextTick(autoResize);
}

function switchMode(e: KeyboardEvent): void {
  if (e.target !== textareaRef.value && menu.value !== 'mode') return;
  e.preventDefault();
  emit('toggleApprovalMode');
}

watch(activeSlashIdx, () => {
  composerRef.value?.querySelector('.command-item.highlighted')?.scrollIntoView({ block: 'nearest' });
}, { flush: 'post' });

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || (e.key === 'Tab' && e.shiftKey)) return;
  if (e.key === 'Escape' && menu.value) {
    menu.value = null;
    focusInput();
    return;
  }
  if (e.target === filterRef.value && !filteredSlashCommands.value.length) return;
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
  }

  if (menu.value === 'files' && fileCandidates.value.length > 0) {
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
    ref="composerRef"
    class="relative px-3 pt-1.5 pb-3 shrink-0"
    @keydown.esc="menu = null"
    @keydown.shift.tab="switchMode"
    :style="{ backgroundColor: 'var(--vc-bg)' }"
  >
    <!-- @ File Autocomplete Popover -->
    <div
      v-if="menu === 'files' && fileCandidates.length > 0"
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

    <!-- Composer and its upward-opening menus -->
    <div
      class="vc-composer-shell relative rounded-xl overflow-visible"
      :style="dragActive ? { outline: '1px dashed var(--vc-brand)', outlineOffset: '2px' } : {}"
      @dragover="onDragOver"
      @dragleave="dragActive = false"
      @drop="onDrop"
    >
      <div v-if="showSlashMenu" class="composer-popup command-menu flex flex-col">
        <input ref="filterRef" v-model="slashQuery" type="text" class="command-filter"
          :placeholder="t('composer.filterCommands')" :aria-label="t('composer.filterCommands')"
          @input="activeSlashIdx = 0" @keydown="onKeydown" />
        <div class="overflow-y-auto p-1">
          <div class="menu-heading">{{ t('composer.slashHeader') }}</div>
          <button v-for="(item, idx) in filteredSlashCommands" :key="item.cmd" type="button"
            class="command-item vc-hover" :class="{ highlighted: idx === activeSlashIdx }"
            :title="item.desc" @click="selectSlashCommand(item)">
            <span>{{ item.label }}</span>
            <span class="menu-description truncate">{{ item.desc }}</span>
          </button>
          <div v-if="!filteredSlashCommands.length" class="menu-heading">{{ t('composer.noCommands') }}</div>
        </div>
      </div>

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
      <!-- Plan Mode Read-Only Banner (REQ-16) -->
      <div
        v-if="canonicalMode === 'plan'"
        class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-t-xl border-b text-[11px]"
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
          @click="selectApprovalMode('acceptEdits')"
        >
          <Play class="w-3 h-3" />
          <span>{{ t('composer.planApproveCta') }}</span>
        </button>
      </div>

      <!-- Prompt Textarea -->
      <div class="px-3 pt-3 pb-2">
        <textarea
          ref="textareaRef"
          v-model="draft"
          rows="1"
          class="w-full bg-transparent resize-none outline-none text-[13px] leading-5 max-h-44 block"
          :placeholder="
            !hasActiveProfile
              ? t('composer.placeholderNoProfile')
              : isRunning
                ? t('composer.placeholderRunning')
                : t('composer.placeholderReady')
          "
          @pointerdown="menu = null"
          @input="handleInput"
          @keydown="onKeydown"
          @paste="onPaste"
        />
      </div>

      <div v-if="extraFiles.length || (ideContext.selection && includeSelection) || (includeDiagnostics && ideContext.diagnostics.length)"
        class="flex flex-wrap gap-1 px-2 pb-1 max-h-24 overflow-auto">
        <button v-if="ideContext.selection && includeSelection" class="context-chip" :title="ideContext.selection.relativePath" @click="includeSelection = false">
          <Code2 class="size-3 shrink-0" />
          <span class="truncate">{{ ideContext.selection.symbolName }} L{{ ideContext.selection.startLine }}–{{ ideContext.selection.endLine }}</span>
          <X class="size-3 shrink-0" />
        </button>
        <button v-if="includeDiagnostics && ideContext.diagnostics.length" class="context-chip" @click="includeDiagnostics = false">
          <AlertTriangle class="size-3" />
          {{ errorCount ? t('composer.errorsCount', { count: errorCount }) : t('composer.diagnosticsCount', { count: ideContext.diagnostics.length }) }}
          <X class="size-3" />
        </button>
        <button v-for="file in extraFiles" :key="file" class="context-chip" :title="file" @click="removeExtraFile(file)">
          <FileText class="size-3 shrink-0" /><span class="truncate">{{ splitFilePath(file).name }}</span><X class="size-3 shrink-0" />
        </button>
      </div>

      <div class="composer-controls flex items-center gap-0.5 px-1.5 pb-1.5" :class="{ running: isRunning }">
        <button type="button" class="control vc-hover" :title="t('composer.addContext')"
          :aria-expanded="menu === 'attach'" @click="toggleMenu('attach')">
          <Plus class="size-[17px]" />
        </button>
        <input ref="fileInputRef" type="file" class="hidden" accept="image/png,image/jpeg,image/webp,image/gif" multiple @change="onFilePicked" />
        <div v-if="menu === 'attach'" class="composer-popup attachment-menu p-1">
          <button class="vc-hover" data-testid="composer-attach-image" @click="menu = null; fileInputRef?.click()">
            <ImagePlus />{{ t('composer.attachImage') }}
          </button>
          <button class="vc-hover" @click="triggerAtPicker"><AtSign />{{ t('composer.atButtonTitle') }}</button>
          <button v-if="ideContext.activeFile" class="vc-hover" :aria-pressed="includeActiveFile" @click="includeActiveFile = !includeActiveFile">
            <FileText /><span class="truncate">{{ splitFilePath(ideContext.activeFile.relativePath).name }}</span><Check v-if="includeActiveFile" class="ml-auto" />
          </button>
          <button v-if="ideContext.selection" class="vc-hover" :aria-pressed="includeSelection" @click="includeSelection = !includeSelection">
            <Code2 />{{ t('composer.toggleSelectionTitle') }}<Check v-if="includeSelection" class="ml-auto" />
          </button>
          <button v-if="ideContext.diagnostics.length" class="vc-hover" :aria-pressed="includeDiagnostics" @click="includeDiagnostics = !includeDiagnostics">
            <AlertTriangle />{{ t('composer.toggleDiagnosticsTitle') }}<Check v-if="includeDiagnostics" class="ml-auto" />
          </button>
        </div>
        <button type="button" class="control vc-hover" :title="t('composer.slashHeader')"
          :aria-expanded="showSlashMenu" @click="showSlashMenu ? menu = null : toggleMenu('commands')">
          <SquareSlash class="size-4" />
        </button>
        <ModelPicker
          class="model-trigger"
          :open="menu === 'model'"
          :profiles="profiles"
          :active-profile-id="activeProfileId"
          :disabled="isRunning"
          @update:open="menu = $event ? 'model' : null"
          @profiles-updated="(p, active) => emit('profilesUpdated', p, active)"
          @open-settings="menu = null; emit('openSettings')"
        />
        <div class="shrink-0">
          <button type="button" class="control effort vc-hover" :disabled="isRunning"
            :title="activeModelSupportsReasoning ? t('reasoning.tooltip', { level: activeReasoningLabel }) : t('reasoning.unsupportedHint')"
            :aria-expanded="menu === 'reasoning'" @click="toggleMenu('reasoning')">
            <Brain class="size-3.5" /><span>{{ activeReasoningLabel }}</span>
          </button>
          <div v-if="menu === 'reasoning'" class="composer-popup reasoning-menu p-1">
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
        <button v-if="ideContext.activeFile && includeActiveFile" type="button" class="context-chip active-file"
          :title="`${ideContext.activeFile.relativePath} · ${t('composer.toggleActiveFileTitle')}`" @click="includeActiveFile = false">
          <FileText class="size-3 shrink-0" />
          <span class="truncate">{{ splitFilePath(ideContext.activeFile.relativePath).name }}</span>
          <X class="size-3 shrink-0" />
        </button>
        <div class="ml-auto flex items-center gap-1 shrink-0 pl-1">
          <button type="button" class="control mode-trigger vc-hover" :class="{ elevated: canonicalMode === 'bypassPermissions' }" :aria-expanded="menu === 'mode'"
            :title="`${activeModeMeta.label}: ${activeModeMeta.desc}`" @click="toggleMenu('mode')">
            <component :is="modeIcons[canonicalMode]" class="size-4" />
            <span>{{ activeModeMeta.label }}</span>
          </button>
          <div v-if="menu === 'mode'" class="composer-popup mode-menu p-1">
            <div class="menu-heading flex items-center justify-between gap-1">
              <span>{{ t('composer.modeMenuTitle') }}</span>
              <span class="menu-description"><kbd>Shift</kbd> <kbd>Tab</kbd> {{ t('composer.switchMode') }}</span>
            </div>
            <button v-for="opt in modeOptions" :key="opt.value" type="button" class="mode-item vc-hover"
              :aria-pressed="canonicalMode === opt.value" @click="selectApprovalMode(opt.value)">
              <component :is="modeIcons[opt.value]" class="size-4 mt-0.5" />
              <span class="min-w-0">
                {{ opt.label }}
                <span class="menu-description block">{{ opt.desc }}</span>
              </span>
              <Check v-if="canonicalMode === opt.value" class="size-4 mt-0.5" />
            </button>
          </div>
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
            class="send-button size-7 rounded-lg flex items-center justify-center shrink-0"
            :disabled="(!draft.trim() && images.length === 0) || (!draft.trim().startsWith('/') && !hasActiveProfile)"
            :title="t('composer.sendTitle')"
            @click="submit('send')"
          >
            <ArrowUp class="w-4 h-4 stroke-[2.25]" />
          </button>
        </div>
      </div>
      <div v-if="processes.length || isRunning" class="flex items-center gap-2 px-3 pb-1.5 text-[10px] select-none"
        :style="{ color: 'var(--vc-fg-faint)' }">
        <button v-if="processes.length" type="button" data-testid="background-bar"
          class="inline-flex items-center gap-1 shrink-0 rounded vc-hover cursor-pointer text-[11px]"
          :title="taskSummary" :aria-label="taskSummary" :aria-expanded="menu === 'tasks'"
          :style="{ color: runningTasks ? 'var(--vc-success)' : 'var(--vc-fg-muted)' }"
          @click="toggleMenu('tasks')">
          <span v-if="runningTasks" class="size-1.5 rounded-full bg-current vc-dot-running" />
          <ListChecks v-else class="size-3.5" />
          {{ runningTasks ? t(runningTasks === 1 ? 'bg.oneTask' : 'bg.manyTasks', { count: runningTasks }) : t('bg.tasks') }}
          <span v-if="failedTasks" class="inline-flex items-center gap-0.5" :style="{ color: 'var(--vc-danger)' }">
            <AlertTriangle class="size-3" />{{ failedTasks }}
          </span>
          <ChevronUp class="size-3" :class="{ 'rotate-180': menu === 'tasks' }" />
        </button>
        <BackgroundProcessPanel v-if="menu === 'tasks' && processes.length" class="composer-popup w-full select-text"
          :processes="processes" :summary="taskSummary"
          @send-logs="menu = null; emit('sendLogs', $event)" @error="emit('error', $event)" />
        <span v-if="isRunning" class="ml-auto truncate" :title="t('composer.runningHint')">{{ t('composer.runningHint') }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.composer-popup {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  max-width: 100%;
  z-index: 30;
  max-height: min(55vh, 420px);
  overflow-y: auto;
  background: var(--vc-bg-elevated);
  color: var(--vc-fg);
  border: 1px solid var(--vc-border);
  border-radius: 9px;
  box-shadow: 0 4px 16px rgb(0 0 0 / 16%), 0 1px 3px rgb(0 0 0 / 10%);
}
.command-menu { width: 440px; }
.attachment-menu { width: 240px; }
.mode-menu { left: auto; right: 0; width: 340px; }
.effort { anchor-name: --effort; }
.reasoning-menu {
  --menu-width: 220px;
  width: var(--menu-width);
  left: clamp(0px, anchor(--effort left, 0px), 100% - var(--menu-width));
}
.menu-heading { padding: 6px 9px; color: var(--vc-fg-muted); font-size: 12px; font-weight: 500; }
.menu-description { color: var(--vc-fg-muted); font-size: 11px; font-weight: 400; }
kbd { padding: 0 4px; border: 1px solid var(--vc-border); border-radius: 4px; font: inherit; }
.command-filter {
  width: 100%;
  padding: 8px 12px;
  font-size: 13px;
  background: transparent;
  outline: none;
  border-bottom: 1px solid var(--vc-border);
}
.command-filter:focus { border-color: var(--vc-fg-muted); }
.command-item, .mode-item, .attachment-menu button {
  width: 100%;
  display: grid;
  grid-template-columns: 32% minmax(0, 1fr);
  align-items: baseline;
  gap: 8px;
  padding: 4px 9px;
  font-size: 13px;
  text-align: left;
  border-radius: 6px;
  cursor: pointer;
}
.mode-item { grid-template-columns: 17px 1fr 16px; align-items: start; padding-block: 6px; }
.attachment-menu button { display: flex; align-items: center; font-size: 12px; padding-block: 7px; }
.attachment-menu svg { width: 15px; height: 15px; flex: none; }
.control {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  gap: 5px;
  min-width: 26px;
  height: 27px;
  border-radius: 7px;
  cursor: pointer;
  font-size: 12px;
}
.control[aria-expanded='true'], .command-item.highlighted { background: var(--vc-bg-hover); }
.mode-trigger { padding-inline: 6px; }
.elevated { color: var(--vc-warn); }
.effort { color: var(--vc-fg-muted); padding-right: 5px; }
.effort svg { display: none; }
.context-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: min(180px, 100%);
  padding: 2px 6px;
  border-radius: 6px;
  font-size: 11px;
  background: color-mix(in srgb, var(--vc-fg) 8%, transparent);
  cursor: pointer;
}
.context-chip:hover { background: var(--vc-bg-hover); }
.active-file { min-width: 58px; max-width: 30%; }
.send-button { background: var(--vc-brand); color: white; cursor: pointer; width: 27px; height: 27px; }
.send-button:disabled { background: var(--vc-brand-soft); color: var(--vc-brand); cursor: default; }
.send-button:hover:enabled { background: var(--vc-brand-hover); }
.vc-composer-shell { container-type: inline-size; anchor-scope: --effort; }
@container (max-width: 480px) {
  .running [data-testid='composer-steer'] span, .running .mode-trigger span { display: none; }
}
@container (max-width: 395px) {
  .mode-trigger span { display: none; }
  .active-file { max-width: 26%; }
}
@container (max-width: 340px) {
  .effort span { display: none; }
  .effort svg { display: block; }
  .effort { padding-right: 0; }
  .model-trigger { max-width: 32%; }
  .running { flex-wrap: wrap; }
}
@container (max-width: 265px) {
  .composer-controls { flex-wrap: wrap; }
}
</style>
