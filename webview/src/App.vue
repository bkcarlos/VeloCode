<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Sparkles,
} from 'lucide-vue-next';
import { DEFAULT_SECURITY_POLICY } from '@shared/defaults';
import type {
  ApprovalDecision,
  AttachedContext,
  ChatMessage,
  FileChangeRecord,
  IdeContextState,
  Locale,
  MessageSegment,
  ModelProfilePublic,
  SecurityPolicyConfig,
  SessionDetail,
  SessionSummary,
  ToolCallState,
} from '@shared/types';
import { onExtensionEvent, rpc } from './bridge/vscodeApi';
import { useI18n } from './i18n';
import ChangedFilesBar from './components/ChangedFilesBar.vue';
import Composer from './components/Composer.vue';
import MarkdownView from './components/MarkdownView.vue';
import SettingsDrawer from './components/SettingsDrawer.vue';
import ToolCallCard from './components/ToolCallCard.vue';
import ToolGroupRow from './components/ToolGroupRow.vue';
import TopBar from './components/TopBar.vue';

const EXPLORATION_TOOLS = new Set(['Read', 'Glob', 'Grep']);
const { locale, setLocale, t } = useI18n();

const profiles = ref<ModelProfilePublic[]>([]);
const activeProfileId = ref<string | null>(null);
const securityPolicy = ref<SecurityPolicyConfig>({ ...DEFAULT_SECURITY_POLICY });
const ideContext = ref<IdeContextState>({ diagnostics: [] });
const sessions = ref<SessionSummary[]>([]);
const activeSession = ref<SessionDetail>({
  id: 'init',
  title: 'New Chat',
  workspaceKey: 'global',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  messageCount: 0,
  messages: [],
});
const isRunning = ref(false);
const settingsOpen = ref(false);
const errorBanner = ref<string | null>(null);
const expandedThinking = ref<Record<string, boolean>>({});
const copiedMsgId = ref<string | null>(null);
const showScrollToBottom = ref(false);

// Live elapsed ticker for streaming assistant turns
const nowTick = ref(Date.now());
let tickTimer: ReturnType<typeof setInterval> | null = null;

watch(isRunning, (running) => {
  if (running) {
    nowTick.value = Date.now();
    if (!tickTimer) {
      tickTimer = setInterval(() => {
        nowTick.value = Date.now();
      }, 200);
    }
  } else if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
});

const scrollContainerRef = ref<HTMLElement | null>(null);
const composerRef = ref<InstanceType<typeof Composer> | null>(null);

const hasActiveProfile = computed(() => {
  const p = profiles.value.find((item) => item.id === activeProfileId.value);
  return Boolean(p && p.hasApiKey);
});

const starterPrompts = computed(() => {
  const prompts: Array<{ label: string; prompt: string }> = [];
  const errCount = ideContext.value.diagnostics.filter((d) => d.severity === 'error').length;
  if (errCount > 0) {
    prompts.push({
      label: t('welcome.promptFixErrorsLabel', { count: errCount }),
      prompt: t('welcome.promptFixErrorsText'),
    });
  }
  if (ideContext.value.activeFile) {
    const fileName =
      ideContext.value.activeFile.relativePath.split('/').pop() || t('welcome.currentFileFallback');
    prompts.push({
      label: t('welcome.promptExplainFileLabel', { file: fileName }),
      prompt: t('welcome.promptExplainFileText', { file: fileName }),
    });
  }
  prompts.push(
    {
      label: t('welcome.promptProjectOverviewLabel'),
      prompt: t('welcome.promptProjectOverviewText'),
    },
    {
      label: t('welcome.promptCodeReviewLabel'),
      prompt: t('welcome.promptCodeReviewText'),
    },
  );
  return prompts.slice(0, 3);
});

// rAF-batched streaming delta accumulator to prevent markdown re-parse jank
const pendingTextDeltas = new Map<string, string>();
const pendingThinkingDeltas = new Map<string, string>();
let rafId: number | null = null;

function appendSegmentDelta(msg: ChatMessage, type: 'text' | 'thinking', delta: string): void {
  if (!delta) return;
  if (!msg.segments) {
    msg.segments = [];
  }
  const last = msg.segments[msg.segments.length - 1];
  if (type === 'text') {
    if (last && last.type === 'text') {
      last.text += delta;
    } else {
      msg.segments.push({ type: 'text', text: delta });
    }
  } else {
    const now = Date.now();
    if (last && last.type === 'thinking') {
      last.text += delta;
      last.endedAt = now;
    } else {
      msg.segments.push({ type: 'thinking', text: delta, startedAt: now, endedAt: now });
    }
  }
}

function ensureToolSegment(msg: ChatMessage, toolUseId: string): void {
  if (!msg.segments) {
    msg.segments = [];
  }
  const exists = msg.segments.some((s) => s.type === 'tool' && s.toolUseId === toolUseId);
  if (!exists) {
    msg.segments.push({ type: 'tool', toolUseId });
  }
}

function flushStreamBuffers(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  let updated = false;
  for (const [msgId, delta] of pendingThinkingDeltas.entries()) {
    const msg = activeSession.value.messages.find((m) => m.id === msgId);
    if (msg) {
      msg.thinking = (msg.thinking ?? '') + delta;
      appendSegmentDelta(msg, 'thinking', delta);
      updated = true;
    }
  }
  pendingThinkingDeltas.clear();

  for (const [msgId, delta] of pendingTextDeltas.entries()) {
    const msg = activeSession.value.messages.find((m) => m.id === msgId);
    if (msg) {
      msg.content += delta;
      appendSegmentDelta(msg, 'text', delta);
      updated = true;
    }
  }
  pendingTextDeltas.clear();

  if (updated) {
    scrollToBottomIfNear();
  }
}

function scheduleFlush(): void {
  if (rafId === null) {
    rafId = requestAnimationFrame(flushStreamBuffers);
  }
}

function onScroll(): void {
  const el = scrollContainerRef.value;
  if (!el) return;
  const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  showScrollToBottom.value = distanceFromBottom > 140;
}

function scrollToBottomIfNear(force = false): void {
  void nextTick(() => {
    const el = scrollContainerRef.value;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (force || distanceFromBottom < 140) {
      el.scrollTop = el.scrollHeight;
      showScrollToBottom.value = false;
    }
  });
}

function showError(msg: string): void {
  errorBanner.value = msg;
  setTimeout(() => {
    if (errorBanner.value === msg) {
      errorBanner.value = null;
    }
  }, 6000);
}

// Chronological block builder with Claude Code-style exploration tool grouping
type RenderBlock =
  | {
      kind: 'thinking';
      key: string;
      text: string;
      durationLabel: string;
      isActive: boolean;
    }
  | {
      kind: 'text';
      key: string;
      text: string;
    }
  | {
      kind: 'tool';
      key: string;
      tool: ToolCallState;
      fileChange?: FileChangeRecord;
    }
  | {
      kind: 'toolGroup';
      key: string;
      tools: ToolCallState[];
    };

function findMatchingFileChange(
  msg: ChatMessage,
  tool: ToolCallState,
): FileChangeRecord | undefined {
  if (!msg.fileChanges?.length) return undefined;
  const rawPath =
    typeof tool.input?.file_path === 'string'
      ? tool.input.file_path
      : typeof tool.input?.path === 'string'
        ? tool.input.path
        : '';
  if (!rawPath) return undefined;
  const norm = rawPath.replace(/\\/g, '/');
  return msg.fileChanges.find((c) => {
    const rel = c.relativePath.replace(/\\/g, '/');
    const abs = c.filePath.replace(/\\/g, '/');
    return abs === norm || rel === norm || norm.endsWith(`/${rel}`) || abs.endsWith(`/${norm}`);
  });
}

function isGroupableExplorationTool(tool: ToolCallState): boolean {
  return (
    EXPLORATION_TOOLS.has(tool.toolName) &&
    (tool.status === 'completed' || tool.status === 'running')
  );
}

function buildRenderBlocks(msg: ChatMessage): RenderBlock[] {
  const toolById = new Map<string, ToolCallState>();
  for (const t of msg.toolCalls ?? []) {
    toolById.set(t.toolUseId, t);
  }

  // Use chronological segments when available; otherwise fall back cleanly for legacy sessions
  const rawSegments: MessageSegment[] =
    msg.segments && msg.segments.length > 0
      ? msg.segments
      : [
          ...(msg.thinking ? [{ type: 'thinking' as const, text: msg.thinking }] : []),
          ...(msg.toolCalls ?? []).map((t) => ({ type: 'tool' as const, toolUseId: t.toolUseId })),
          ...(msg.content ? [{ type: 'text' as const, text: msg.content }] : []),
        ];

  const blocks: RenderBlock[] = [];
  let pendingGroup: ToolCallState[] = [];

  const flushGroup = () => {
    if (pendingGroup.length === 0) return;
    if (pendingGroup.length === 1) {
      const only = pendingGroup[0];
      blocks.push({
        kind: 'tool',
        key: `${msg.id}:tool:${only.toolUseId}`,
        tool: only,
        fileChange: findMatchingFileChange(msg, only),
      });
    } else {
      blocks.push({
        kind: 'toolGroup',
        key: `${msg.id}:grp:${pendingGroup[0].toolUseId}`,
        tools: [...pendingGroup],
      });
    }
    pendingGroup = [];
  };

  rawSegments.forEach((seg, idx) => {
    if (seg.type === 'tool') {
      const tool = toolById.get(seg.toolUseId);
      if (!tool) return;
      if (isGroupableExplorationTool(tool)) {
        pendingGroup.push(tool);
      } else {
        flushGroup();
        blocks.push({
          kind: 'tool',
          key: `${msg.id}:tool:${tool.toolUseId}`,
          tool,
          fileChange: findMatchingFileChange(msg, tool),
        });
      }
      return;
    }

    flushGroup();

    if (seg.type === 'thinking') {
      if (!seg.text.trim()) return;
      const isLast = idx === rawSegments.length - 1;
      const isActive = Boolean(msg.isStreaming && isLast);
      let durationLabel = '';
      if (seg.startedAt) {
        const end = isActive ? nowTick.value : seg.endedAt ?? seg.startedAt;
        const sec = Math.max(0.1, (end - seg.startedAt) / 1000);
        if (sec >= 0.4) {
          durationLabel = `${sec.toFixed(1)}s`;
        }
      }
      blocks.push({
        kind: 'thinking',
        key: `${msg.id}:think:${idx}`,
        text: seg.text,
        durationLabel,
        isActive,
      });
    } else if (seg.type === 'text') {
      if (!seg.text.trim()) return;
      blocks.push({
        kind: 'text',
        key: `${msg.id}:text:${idx}`,
        text: seg.text,
      });
    }
  });

  flushGroup();
  return blocks;
}

function getStreamingStatusLabel(msg: ChatMessage): string {
  const tools = msg.toolCalls ?? [];
  const awaiting = tools.find((t) => t.status === 'awaiting-approval');
  if (awaiting) {
    return t('status.waitingApproval', { tool: awaiting.toolName });
  }
  const running = [...tools].reverse().find((t) => t.status === 'running');
  if (running) {
    if (running.toolName === 'Bash') return t('status.runningBash');
    if (running.toolName === 'Edit' || running.toolName === 'Write') return t('status.editingFile');
    if (running.toolName === 'Read') return t('status.readingFile');
    if (running.toolName === 'Grep' || running.toolName === 'Glob') return t('status.searchingCode');
    return t('status.runningTool', { tool: running.toolName });
  }
  const lastSeg = msg.segments?.[msg.segments.length - 1];
  if (lastSeg?.type === 'thinking') {
    return t('status.thinking');
  }
  if (msg.content) {
    return t('status.responding');
  }
  return t('status.planning');
}

function formatElapsed(createdAt: number): string {
  const sec = Math.max(0, (nowTick.value - createdAt) / 1000);
  return `${sec.toFixed(1)}s`;
}

function formatTokens(n?: number): string {
  if (!n) return '';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

async function copyMessageContent(msg: ChatMessage): Promise<void> {
  const text = msg.content?.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copiedMsgId.value = msg.id;
    setTimeout(() => {
      if (copiedMsgId.value === msg.id) {
        copiedMsgId.value = null;
      }
    }, 1400);
  } catch {
    // ignore clipboard failures
  }
}

let unsubEvents: (() => void) | null = null;

onMounted(async () => {
  unsubEvents = onExtensionEvent((evt) => {
    switch (evt.kind) {
      case 'event:ideContext':
        ideContext.value = evt.payload;
        break;
      case 'event:runningState':
        isRunning.value = evt.payload.isRunning;
        break;
      case 'event:userMessage':
        activeSession.value.messages.push(evt.payload);
        scrollToBottomIfNear(true);
        break;
      case 'event:assistantStart':
        activeSession.value.messages.push({
          id: evt.payload.messageId,
          role: 'assistant',
          content: '',
          thinking: '',
          segments: [],
          modelId: evt.payload.modelId,
          profileName: evt.payload.profileName,
          toolCalls: [],
          fileChanges: [],
          createdAt: Date.now(),
          isStreaming: true,
        });
        scrollToBottomIfNear(true);
        break;
      case 'event:textDelta': {
        const prev = pendingTextDeltas.get(evt.payload.messageId) ?? '';
        pendingTextDeltas.set(evt.payload.messageId, prev + evt.payload.delta);
        scheduleFlush();
        break;
      }
      case 'event:thinkingDelta': {
        const prev = pendingThinkingDeltas.get(evt.payload.messageId) ?? '';
        pendingThinkingDeltas.set(evt.payload.messageId, prev + evt.payload.delta);
        scheduleFlush();
        break;
      }
      case 'event:toolUpdate': {
        // Flush any buffered text/thinking first to preserve exact chronological order
        flushStreamBuffers();
        const msg = activeSession.value.messages.find((m) => m.id === evt.payload.messageId);
        if (!msg) break;
        if (!msg.toolCalls) msg.toolCalls = [];
        const idx = msg.toolCalls.findIndex((t) => t.toolUseId === evt.payload.toolCall.toolUseId);
        if (idx >= 0) {
          msg.toolCalls[idx] = {
            ...msg.toolCalls[idx],
            ...evt.payload.toolCall,
            approval:
              evt.payload.toolCall.status === 'awaiting-approval'
                ? msg.toolCalls[idx].approval
                : undefined,
          };
        } else {
          msg.toolCalls.push(evt.payload.toolCall);
        }
        ensureToolSegment(msg, evt.payload.toolCall.toolUseId);
        scrollToBottomIfNear();
        break;
      }
      case 'event:approvalRequest': {
        flushStreamBuffers();
        const msg = activeSession.value.messages.find((m) => m.id === evt.payload.messageId);
        if (!msg) break;
        if (!msg.toolCalls) msg.toolCalls = [];
        const idx = msg.toolCalls.findIndex(
          (t) => t.toolUseId === evt.payload.approval.toolUseId,
        );
        if (idx >= 0) {
          msg.toolCalls[idx] = {
            ...msg.toolCalls[idx],
            status: 'awaiting-approval',
            approval: evt.payload.approval,
          };
        } else {
          msg.toolCalls.push({
            toolUseId: evt.payload.approval.toolUseId,
            toolName: evt.payload.approval.toolName,
            input: evt.payload.approval.input,
            status: 'awaiting-approval',
            startedAt: Date.now(),
            approval: evt.payload.approval,
          });
        }
        ensureToolSegment(msg, evt.payload.approval.toolUseId);
        scrollToBottomIfNear(true);
        break;
      }
      case 'event:fileChange': {
        const msg = activeSession.value.messages.find((m) => m.id === evt.payload.messageId);
        if (!msg) break;
        if (!msg.fileChanges) msg.fileChanges = [];
        const idx = msg.fileChanges.findIndex((c) => c.id === evt.payload.change.id);
        if (idx >= 0) {
          msg.fileChanges[idx] = evt.payload.change;
        } else {
          msg.fileChanges.push(evt.payload.change);
        }
        scrollToBottomIfNear();
        break;
      }
      case 'event:checkpointReady': {
        const msg = activeSession.value.messages.find((m) => m.id === evt.payload.messageId);
        if (msg) {
          msg.checkpointUuid = evt.payload.checkpointUuid;
        }
        break;
      }
      case 'event:assistantDone': {
        flushStreamBuffers();
        const msg = activeSession.value.messages.find((m) => m.id === evt.payload.messageId);
        if (msg) {
          msg.isStreaming = false;
          msg.usage = evt.payload.usage;
          if (evt.payload.error) {
            showError(evt.payload.error);
          }
        }
        scrollToBottomIfNear();
        break;
      }
      case 'event:sessionsUpdated':
        sessions.value = evt.payload.sessions;
        break;
      case 'event:profilesUpdated':
        profiles.value = evt.payload.profiles;
        activeProfileId.value = evt.payload.activeProfileId;
        break;
      case 'event:localeUpdated':
        setLocale(evt.payload.locale);
        break;
      case 'event:openSettings':
        settingsOpen.value = true;
        break;
      case 'event:attachSelection':
        composerRef.value?.focusAndAttachSelection();
        break;
    }
  });

  try {
    const state = await rpc('bootstrap');
    setLocale(state.locale ?? 'en');
    profiles.value = state.profiles;
    activeProfileId.value = state.activeProfileId;
    securityPolicy.value = state.securityPolicy;
    ideContext.value = state.ideContext;
    sessions.value = state.sessions;
    activeSession.value = state.activeSession;
    isRunning.value = state.isRunning;
    scrollToBottomIfNear(true);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
});

onUnmounted(() => {
  unsubEvents?.();
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
  }
  if (tickTimer) {
    clearInterval(tickTimer);
  }
});

async function handleSend(text: string, context: AttachedContext): Promise<void> {
  errorBanner.value = null;
  try {
    await rpc('chat:send', { text, context });
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function handleQuickPrompt(prompt: string): Promise<void> {
  if (!hasActiveProfile.value) {
    settingsOpen.value = true;
    return;
  }
  await handleSend(prompt, {
    includeActiveFile: Boolean(ideContext.value.activeFile),
    includeDiagnostics: ideContext.value.diagnostics.some((d) => d.severity === 'error'),
  });
}

async function handleAbort(): Promise<void> {
  await rpc('chat:abort');
}

async function handleRespondApproval(requestId: string, decision: ApprovalDecision): Promise<void> {
  await rpc('approval:respond', { requestId, decision });
}

async function handleOpenDiff(changeId: string): Promise<void> {
  await rpc('diff:open', { changeId });
}

async function handleRevertFile(msg: ChatMessage, changeId: string): Promise<void> {
  const res = await rpc('diff:revertFile', { changeId });
  if (res.reverted && msg.fileChanges) {
    const item = msg.fileChanges.find((c) => c.id === changeId);
    if (item) item.reverted = true;
  } else if (res.message) {
    showError(res.message);
  }
}

async function handleRewindTurn(
  msg: ChatMessage,
  turnId: string,
  checkpointUuid?: string,
): Promise<void> {
  const res = await rpc('diff:rewindTurn', { turnId, checkpointUuid });
  if (res.rewound && msg.fileChanges) {
    for (const c of msg.fileChanges) {
      c.reverted = true;
    }
  } else if (res.message) {
    showError(res.message);
  }
}

async function handleNewSession(): Promise<void> {
  const res = await rpc('session:new');
  sessions.value = res.sessions;
  activeSession.value = res.activeSession;
}

async function handleSelectSession(id: string): Promise<void> {
  const res = await rpc('session:select', { id });
  activeSession.value = res.activeSession;
  scrollToBottomIfNear(true);
}

async function handleForkSession(id: string): Promise<void> {
  const res = await rpc('session:fork', { id });
  sessions.value = res.sessions;
  activeSession.value = res.activeSession;
  scrollToBottomIfNear(true);
}

async function handleDeleteSession(id: string): Promise<void> {
  const res = await rpc('session:delete', { id });
  sessions.value = res.sessions;
  activeSession.value = res.activeSession;
}

async function handleToggleApprovalMode(): Promise<void> {
  const next =
    securityPolicy.value.approvalMode === 'silent-safe' ? 'strict-confirm' : 'silent-safe';
  securityPolicy.value = await rpc('policy:update', { approvalMode: next });
}

async function handleUpdateLocale(nextLocale: Locale): Promise<void> {
  setLocale(nextLocale);
  try {
    await rpc('locale:update', { locale: nextLocale });
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function handleSlashCommand(cmd: string): Promise<void> {
  switch (cmd) {
    case 'new':
    case 'clear':
      if (!isRunning.value) {
        await handleNewSession();
      }
      break;
    case 'fork':
      if (!isRunning.value) {
        await handleForkSession(activeSession.value.id);
      }
      break;
    case 'settings':
      settingsOpen.value = true;
      break;
    case 'mode':
      await handleToggleApprovalMode();
      break;
    case 'lang':
    case 'language':
      await handleUpdateLocale(locale.value === 'en' ? 'zh-CN' : 'en');
      break;
  }
}
</script>

<template>
  <div class="relative flex flex-col h-full w-full overflow-hidden">
    <TopBar
      :sessions="sessions"
      :active-session-id="activeSession.id"
      :active-session-title="activeSession.title"
      :is-running="isRunning"
      @new-session="handleNewSession"
      @select-session="handleSelectSession"
      @fork-session="handleForkSession"
      @delete-session="handleDeleteSession"
      @open-settings="settingsOpen = true"
    />

    <!-- Error Toast Banner -->
    <div
      v-if="errorBanner"
      class="px-3 py-1.5 text-xs border-b flex items-center justify-between gap-2 shrink-0"
      :style="{
        backgroundColor: 'var(--vc-danger-soft)',
        borderColor: 'var(--vc-danger)',
        color: 'var(--vc-danger)',
      }"
    >
      <span class="break-words leading-snug">{{ errorBanner }}</span>
      <button
        type="button"
        class="shrink-0 opacity-75 hover:opacity-100 cursor-pointer px-1"
        @click="errorBanner = null"
      >
        ✕
      </button>
    </div>

    <!-- Main Chat Stream Wrapper (anchors jump-to-bottom cleanly above Composer) -->
    <div class="relative flex-1 min-h-0 flex flex-col">
      <main
        ref="scrollContainerRef"
        class="flex-1 overflow-y-auto px-3.5 py-4 space-y-5"
        @scroll="onScroll"
      >
      <!-- Claude Code Minimal Welcome Canvas -->
      <div
        v-if="activeSession.messages.length === 0"
        class="h-full flex flex-col items-center justify-center text-center px-3"
      >
        <div class="w-full max-w-[300px] space-y-5">
          <div class="flex flex-col items-center space-y-2.5">
            <div
              class="w-10 h-10 rounded-xl flex items-center justify-center border"
              :style="{
                borderColor: 'var(--vc-brand-border)',
                backgroundColor: 'var(--vc-brand-soft)',
              }"
            >
              <Sparkles class="w-5 h-5" :style="{ color: 'var(--vc-brand)' }" />
            </div>
            <div class="space-y-1">
              <div class="text-[14px] font-semibold tracking-tight">
                VeloCode
                <span
                  v-if="ideContext.workspaceName"
                  class="font-normal text-xs ml-1"
                  :style="{ color: 'var(--vc-fg-muted)' }"
                >
                  · {{ ideContext.workspaceName }}
                </span>
              </div>
              <p class="text-[12px] leading-relaxed" :style="{ color: 'var(--vc-fg-muted)' }">
                {{ t('welcome.subtitlePrefix') }}
                <code class="font-mono text-[11px]">@</code>
                {{ t('welcome.subtitleMid') }}
                <code class="font-mono text-[11px]">/</code>
                {{ t('welcome.subtitleSuffix') }}
              </p>
            </div>
          </div>

          <!-- Primary CTA if API not configured -->
          <div v-if="!hasActiveProfile">
            <button
              type="button"
              class="w-full py-2 px-3 rounded-lg text-xs font-medium cursor-pointer transition-opacity hover:opacity-90"
              :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
              @click="settingsOpen = true"
            >
              {{ t('welcome.configureCta') }}
            </button>
          </div>

          <!-- Quick Suggested Prompts (Claude Code Style) -->
          <div v-else class="space-y-1.5 text-left">
            <button
              v-for="item in starterPrompts"
              :key="item.label"
              type="button"
              class="w-full px-3 py-2 rounded-lg border text-xs vc-hover cursor-pointer flex items-center justify-between gap-2 transition-colors"
              :style="{
                borderColor: 'var(--vc-border-subtle)',
                backgroundColor: 'var(--vc-bg-subtle)',
                color: 'var(--vc-fg)',
              }"
              @click="handleQuickPrompt(item.prompt)"
            >
              <span class="truncate">{{ item.label }}</span>
              <ChevronRight class="w-3.5 h-3.5 shrink-0 opacity-45" />
            </button>
          </div>
        </div>
      </div>

      <!-- Messages Feed -->
      <template v-for="msg in activeSession.messages" :key="msg.id">
        <!-- User Turn -->
        <div v-if="msg.role === 'user'" class="group">
          <div
            class="rounded-xl px-3.5 py-2.5 text-[13px] border relative"
            :style="{
              backgroundColor: 'var(--vc-bg-user)',
              borderColor: 'var(--vc-border-subtle)',
            }"
          >
            <div v-if="msg.attachedContextLabel?.length" class="flex flex-wrap gap-1 mb-1.5">
              <span
                v-for="label in msg.attachedContextLabel"
                :key="label"
                class="px-1.5 py-0.5 rounded text-[10.5px] font-mono"
                :style="{
                  backgroundColor: 'var(--vc-code-bg)',
                  color: 'var(--vc-fg-muted)',
                }"
              >
                {{ label }}
              </span>
            </div>
            <div class="whitespace-pre-wrap break-words leading-relaxed">{{ msg.content }}</div>

            <!-- Hover Copy Prompt Button -->
            <button
              type="button"
              class="absolute right-2 top-2 p-1 rounded opacity-0 group-hover:opacity-75 hover:!opacity-100 vc-hover cursor-pointer"
              :title="t('chat.copyPrompt')"
              @click="copyMessageContent(msg)"
            >
              <Check v-if="copiedMsgId === msg.id" class="w-3 h-3" :style="{ color: 'var(--vc-success)' }" />
              <Copy v-else class="w-3 h-3" />
            </button>
          </div>
        </div>

        <!-- Assistant Turn (Interleaved Chronological Timeline) -->
        <div v-else class="group/assistant space-y-2.5">
          <template v-for="block in buildRenderBlocks(msg)" :key="block.key">
            <!-- Minimal Collapsible Thinking Row -->
            <div v-if="block.kind === 'thinking'" class="text-xs">
              <button
                type="button"
                class="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-md vc-hover cursor-pointer select-none"
                :style="{ color: 'var(--vc-fg-muted)' }"
                @click="expandedThinking[block.key] = !expandedThinking[block.key]"
              >
                <component
                  :is="expandedThinking[block.key] ? ChevronDown : ChevronRight"
                  class="w-3.5 h-3.5 opacity-60"
                />
                <span :class="{ 'vc-shimmer': block.isActive }">
                  {{
                    block.isActive
                      ? t('chat.thinkingActive')
                      : block.durationLabel
                        ? t('chat.thoughtFor', { duration: block.durationLabel })
                        : t('chat.thoughtProcess')
                  }}
                </span>
              </button>
              <div
                v-if="expandedThinking[block.key]"
                class="ml-[9px] pl-3 mt-1 mb-1 border-l text-[11.5px] whitespace-pre-wrap leading-relaxed max-h-60 overflow-y-auto"
                :style="{
                  borderColor: 'var(--vc-border)',
                  color: 'var(--vc-fg-muted)',
                }"
              >
                {{ block.text }}
              </div>
            </div>

            <!-- Grouped Exploration Tools (Claude Code "Explored N files, M searches") -->
            <ToolGroupRow
              v-else-if="block.kind === 'toolGroup'"
              :tools="block.tools"
              @respond-approval="handleRespondApproval"
              @open-diff="handleOpenDiff"
            />

            <!-- Single Tool Call Row (Edit/Write/Bash/Single Read) -->
            <ToolCallCard
              v-else-if="block.kind === 'tool'"
              :tool="block.tool"
              :file-change="block.fileChange"
              @respond-approval="handleRespondApproval"
              @open-diff="handleOpenDiff"
            />

            <!-- Interleaved Assistant Markdown Text -->
            <div v-else-if="block.kind === 'text'" class="px-1">
              <MarkdownView :content="block.text" />
            </div>
          </template>

          <!-- Live Streaming Activity Indicator (Claude Code Working Line) -->
          <div
            v-if="msg.isStreaming"
            class="flex items-center gap-2 px-1.5 pt-0.5 text-[11.5px] select-none"
            :style="{ color: 'var(--vc-fg-muted)' }"
          >
            <span
              class="w-2 h-2 rounded-full vc-dot-running shrink-0"
              :style="{ backgroundColor: 'var(--vc-brand)' }"
            />
            <span class="vc-shimmer">{{ getStreamingStatusLabel(msg) }}</span>
            <span class="font-mono text-[10.5px]" :style="{ color: 'var(--vc-fg-faint)' }">
              {{ formatElapsed(msg.createdAt) }}
            </span>
          </div>

          <!-- Changed Files Summary & Native Diff / Revert Bar -->
          <ChangedFilesBar
            v-if="msg.fileChanges && msg.fileChanges.length > 0"
            :changes="msg.fileChanges"
            :checkpoint-uuid="msg.checkpointUuid"
            @open-diff="handleOpenDiff"
            @revert-file="(changeId) => handleRevertFile(msg, changeId)"
            @rewind-turn="(turnId, cp) => handleRewindTurn(msg, turnId, cp)"
          />

          <!-- Subtle Completed Turn Footer & Copy Action -->
          <div
            v-if="!msg.isStreaming && (msg.content || msg.modelId || msg.usage)"
            class="flex items-center justify-between gap-2 px-1 pt-0.5 text-[10.5px]"
            :style="{ color: 'var(--vc-fg-faint)' }"
          >
            <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono min-w-0">
              <span v-if="msg.modelId" class="truncate max-w-[160px]">{{ msg.modelId }}</span>
              <span v-if="msg.usage?.inputTokens || msg.usage?.outputTokens">
                {{ formatTokens(msg.usage?.inputTokens) || 0 }} in · {{ formatTokens(msg.usage?.outputTokens) || 0 }} out
              </span>
              <span v-if="msg.usage?.durationMs">
                {{ (msg.usage.durationMs / 1000).toFixed(1) }}s
              </span>
            </div>
            <button
              v-if="msg.content"
              type="button"
              class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded vc-hover cursor-pointer opacity-0 group-hover/assistant:opacity-80 hover:!opacity-100 shrink-0"
              :style="{ color: 'var(--vc-fg-muted)' }"
              :title="t('chat.copyResponse')"
              @click="copyMessageContent(msg)"
            >
              <Check v-if="copiedMsgId === msg.id" class="w-3 h-3" :style="{ color: 'var(--vc-success)' }" />
              <Copy v-else class="w-3 h-3" />
              <span>{{ copiedMsgId === msg.id ? t('common.copied') : t('common.copy') }}</span>
            </button>
          </div>
        </div>
      </template>
      </main>

      <!-- Floating Jump-to-Bottom Button -->
      <div
        v-if="showScrollToBottom"
        class="pointer-events-none absolute left-0 right-0 bottom-3 flex justify-center z-10"
      >
        <button
          type="button"
          class="pointer-events-auto inline-flex items-center gap-1 px-2.5 py-1 rounded-full border shadow-lg text-[11px] cursor-pointer vc-hover"
          :style="{
            backgroundColor: 'var(--vc-bg-elevated)',
            borderColor: 'var(--vc-border)',
            color: 'var(--vc-fg)',
          }"
          @click="scrollToBottomIfNear(true)"
        >
          <ArrowDown class="w-3 h-3" />
          <span>{{ t('chat.jumpToBottom') }}</span>
        </button>
      </div>
    </div>

    <Composer
      ref="composerRef"
      :ide-context="ideContext"
      :profiles="profiles"
      :active-profile-id="activeProfileId"
      :approval-mode="securityPolicy.approvalMode"
      :is-running="isRunning"
      :has-active-profile="hasActiveProfile"
      @send="handleSend"
      @abort="handleAbort"
      @toggle-approval-mode="handleToggleApprovalMode"
      @slash-command="handleSlashCommand"
      @profiles-updated="
        (p, active) => {
          profiles = p;
          activeProfileId = active;
        }
      "
      @open-settings="settingsOpen = true"
    />

    <SettingsDrawer
      :open="settingsOpen"
      :locale="locale"
      :profiles="profiles"
      :active-profile-id="activeProfileId"
      :security-policy="securityPolicy"
      @close="settingsOpen = false"
      @locale-change="handleUpdateLocale"
      @profiles-updated="
        (p, active) => {
          profiles = p;
          activeProfileId = active;
        }
      "
      @policy-updated="(pol) => (securityPolicy = pol)"
    />
  </div>
</template>
