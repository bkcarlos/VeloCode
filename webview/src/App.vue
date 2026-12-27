<script setup lang="ts">
import { canUseProfile } from '@shared/oauth';
import { computed, nextTick, onMounted, onUnmounted, provide, reactive, ref, watch } from 'vue';
import {
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronRight,
  Compass,
  Copy,
  GitBranch,
  Layers,
  Loader2,
  Navigation,
  Play,
  Settings2,
  Sparkles,
} from 'lucide-vue-next';
import { appendCompactionNotice } from '@shared/compaction';
import {
  DEFAULT_EXECUTION_BUDGET,
  DEFAULT_SECURITY_POLICY,
  DEFAULT_THINKING_PREFERENCES,
} from '@shared/defaults';
import {
  inferSupportsReasoning,
  PLAN_TOOL_NAMES,
  summarizeThinkingActionHint,
  synthesizePreToolIntent,
} from '@shared/thinkingIntent';
import type {
  ApprovalDecision,
  AttachedContext,
  BackgroundProcessInfo,
  CanonicalApprovalMode,
  ChatMessage,
  CompactionNotice,
  ExecutionBudgetConfig,
  FileChangeRecord,
  IdeContextState,
  ImageAttachment,
  Locale,
  McpState,
  MemoryNotice,
  MemoryState,
  MessageQueueState,
  MessageSegment,
  ModelProfilePublic,
  QueuedMessage,
  ReasoningEffort,
  SecurityPolicyConfig,
  SessionDetail,
  SessionSummary,
  SubAgentInfo,
  ThinkingPreferences,
  ToolCallState,
} from '@shared/types';
import { onExtensionEvent, rpc } from './bridge/vscodeApi';
import { inferSupportsVision } from '@shared/images';
import { attachmentSrc, type LightboxImage } from './utils/images';
import HistoryTurn from './components/HistoryTurn.vue';
import { buildPromptNavItems, activePromptIndex } from '@shared/promptNav';
import PromptNavDots from './components/PromptNavDots.vue';
import ImageLightbox from './components/ImageLightbox.vue';
import { useI18n } from './i18n';
import Composer from './components/Composer.vue';
import BackgroundProcessBar from './components/BackgroundProcessBar.vue';
import CodeRefChip from './components/CodeRefChip.vue';
import DiffReviewCard from './components/DiffReviewCard.vue';
import MarkdownView from './components/MarkdownView.vue';
import MemoryBanner from './components/MemoryBanner.vue';
import MemoryNoticeRow from './components/MemoryNoticeRow.vue';
import MessageQueuePanel from './components/MessageQueuePanel.vue';
import SettingsDrawer from './components/SettingsDrawer.vue';
import SubAgentsPanel from './components/SubAgentsPanel.vue';
import TaskChecklist from './components/TaskChecklist.vue';
import { taskBoundaries } from './utils/taskTimeline';
import ThinkingBlock from './components/ThinkingBlock.vue';
import ToolCallCard from './components/ToolCallCard.vue';
import ToolGroupRow from './components/ToolGroupRow.vue';
import TopBar from './components/TopBar.vue';

const { locale, setLocale, t } = useI18n();

const profiles = ref<ModelProfilePublic[]>([]);
const activeProfileId = ref<string | null>(null);
const securityPolicy = ref<SecurityPolicyConfig>({ ...DEFAULT_SECURITY_POLICY });
const executionBudget = ref<ExecutionBudgetConfig>({ ...DEFAULT_EXECUTION_BUDGET });
const thinkingPreferences = ref<ThinkingPreferences>({ ...DEFAULT_THINKING_PREFERENCES });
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
const messageQueue = ref<MessageQueueState>({ items: [], pendingSteers: [], paused: false });
const memoryState = ref<MemoryState>({ items: [], sessionExcluded: [] });
const mcpState = ref<McpState>({ servers: [], globalConfigPath: '' });
const backgroundProcesses = ref<BackgroundProcessInfo[]>([]);
const subAgents = ref<SubAgentInfo[]>([]);
// REQ-04: running foreground Bash tool calls that can be moved to the background
const foregroundCommands = reactive(new Set<string>());
provide('vcForegroundCommands', foregroundCommands);
provide('vcMoveToBackground', async (toolUseId: string) => {
  try {
    const res = await rpc('bash:moveToBackground', { toolUseId });
    if (!res.moved) showError(t('bg.moveFailed'));
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
});
const isCompacting = ref(false);
const settingsOpen = ref(false);
const settingsInitialTab = ref<'profiles' | 'execution' | 'security' | 'memory' | 'mcp'>('profiles');
const errorBanner = ref<string | null>(null);
const expandedCompactions = ref<Record<string, boolean>>({});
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
  return canUseProfile(p) && Boolean(p?.modelId);
});

const activeModelSupportsReasoning = computed(() => {
  const p = profiles.value.find((item) => item.id === activeProfileId.value);
  return p?.modelId ? inferSupportsReasoning(p.modelId) : true;
});

const activeModelSupportsVision = computed(() => {
  const p = profiles.value.find((item) => item.id === activeProfileId.value);
  return p?.modelId ? inferSupportsVision(p.modelId) : true;
});

// REQ-10: shared image lightbox (gallery) for user attachments and images read by tools
const lightbox = ref<{ images: LightboxImage[]; index: number } | null>(null);
function openLightbox(images: LightboxImage[], index: number): void {
  lightbox.value = { images, index };
}
provide('vcOpenLightbox', openLightbox);

function openAttachmentLightbox(msg: ChatMessage, index: number): void {
  openLightbox(
    (msg.attachedImages ?? []).map((img) => ({
      src: attachmentSrc(img),
      name: img.name ?? 'image',
      width: img.width,
      height: img.height,
    })),
    index,
  );
}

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
    if (last && last.type === 'thinking' && !last.isComplete) {
      last.isComplete = true;
      last.endedAt = Date.now();
    }
    if (last && last.type === 'text') {
      last.text += delta;
    } else {
      msg.segments.push({ type: 'text', text: delta });
    }
  } else {
    const now = Date.now();
    if (last && last.type === 'thinking' && !last.isComplete) {
      last.text += delta;
      last.endedAt = now;
    } else {
      msg.segments.push({
        type: 'thinking',
        text: delta,
        startedAt: now,
        endedAt: now,
        isComplete: false,
      });
    }
  }
}

function ensureToolSegment(msg: ChatMessage, toolUseId: string): void {
  if (!msg.segments) {
    msg.segments = [];
  }
  const last = msg.segments[msg.segments.length - 1];
  if (last && last.type === 'thinking' && !last.isComplete) {
    last.isComplete = true;
    last.endedAt = Date.now();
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
  // REQ-11: reveal the dot navigator while scrolling and sync the active turn
  isScrolling.value = true;
  if (scrollIdleTimer) clearTimeout(scrollIdleTimer);
  scrollIdleTimer = setTimeout(() => (isScrolling.value = false), 900);
  scheduleActivePromptSync();
}

// ---------------------------------------------------------------------------
// REQ-11: prompt navigation dots
// ---------------------------------------------------------------------------
const isScrolling = ref(false);
let scrollIdleTimer: ReturnType<typeof setTimeout> | null = null;
const activePromptId = ref<string | null>(null);
let promptSyncRaf: number | null = null;

const promptNavItems = computed(() => buildPromptNavItems(activeSession.value.messages));
const longConversation = computed(() => promptNavItems.value.length > 50);

function syncActivePrompt(): void {
  promptSyncRaf = null;
  const container = scrollContainerRef.value;
  if (!container) return;
  const cTop = container.getBoundingClientRect().top;
  const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 4;
  const index = activePromptIndex(promptNodes.length, i => promptNodes[i].getBoundingClientRect().top - cTop,
    atBottom ? container.clientHeight * 0.6 : 48);
  activePromptId.value = promptNodes[index]?.dataset.userMsg ?? null;
}

function scheduleActivePromptSync(): void {
  if (promptSyncRaf === null) promptSyncRaf = requestAnimationFrame(syncActivePrompt);
}

function jumpToPrompt(id: string): void {
  const container = scrollContainerRef.value;
  const el = container?.querySelector<HTMLElement>(`[data-user-msg="${id}"]`);
  if (!container || !el) return;
  const top = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 8;
  container.scrollTo({ top, behavior: 'smooth' });
  activePromptId.value = id;
}

function jumpToTop(): void {
  scrollContainerRef.value?.scrollTo({ top: 0, behavior: 'smooth' });
}

let promptNodes: HTMLElement[] = [];
watch(
  [scrollContainerRef, () => activeSession.value.id, () => promptNavItems.value.map(p => p.id).join(',')],
  ([root], _, onCleanup) => {
    promptNodes = root ? Array.from(root.querySelectorAll<HTMLElement>('[data-user-msg]')) : [];
    if (!root || promptNodes.length <= 2) return;
    const observer = new IntersectionObserver(scheduleActivePromptSync, { root, rootMargin: '-48px 0px 0px' });
    for (const node of promptNodes) observer.observe(node);
    onCleanup(() => observer.disconnect());
    scheduleActivePromptSync();
  },
  { flush: 'post' },
);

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
  | { kind: 'task'; key: string; step?: number }
  | {
      kind: 'thinking';
      key: string;
      text: string;
      durationLabel: string;
      summaryHint?: string;
      isActive: boolean;
    }
  | {
      kind: 'intent';
      key: string;
      text: string;
    }
  | {
      kind: 'text';
      key: string;
      text: string;
    }
  | {
      kind: 'steer';
      key: string;
      text: string;
    }
  | {
      kind: 'memory';
      key: string;
      notice: MemoryNotice;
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

function isGroupableTrajectoryTool(tool: ToolCallState): boolean {
  // Keep awaiting-approval tools standalone so inline confirmation cards are never hidden inside a collapsed trajectory.
  return tool.status !== 'awaiting-approval';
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
          ...(msg.thinking ? [{ type: 'thinking' as const, text: msg.thinking, isComplete: !msg.isStreaming }] : []),
          ...(msg.toolCalls ?? []).map((t) => ({ type: 'tool' as const, toolUseId: t.toolUseId })),
          ...(msg.content ? [{ type: 'text' as const, text: msg.content }] : []),
        ];

  const blocks: RenderBlock[] = [];
  let pendingGroup: ToolCallState[] = [];
  let hasPrecedingTextIntent = false;
  let precedingThinkingText: string | undefined;

  const ensurePreActionIntent = (toolsForBlock: ToolCallState[], keySuffix: string) => {
    if (hasPrecedingTextIntent || toolsForBlock.length === 0) {
      return;
    }
    const intentText = synthesizePreToolIntent(
      toolsForBlock,
      precedingThinkingText,
      locale.value,
    );
    if (intentText) {
      blocks.push({
        kind: 'intent',
        key: `${msg.id}:intent:${keySuffix}`,
        text: intentText,
      });
    }
  };

  const flushGroup = () => {
    if (pendingGroup.length === 0) return;
    if (pendingGroup.length === 1) {
      const only = pendingGroup[0];
      ensurePreActionIntent([only], only.toolUseId);
      blocks.push({
        kind: 'tool',
        key: `${msg.id}:tool:${only.toolUseId}`,
        tool: only,
        fileChange: findMatchingFileChange(msg, only),
      });
    } else {
      ensurePreActionIntent(pendingGroup, pendingGroup[0].toolUseId);
      blocks.push({
        kind: 'toolGroup',
        key: `${msg.id}:grp:${pendingGroup[0].toolUseId}`,
        tools: [...pendingGroup],
      });
    }
    pendingGroup = [];
    hasPrecedingTextIntent = false;
    precedingThinkingText = undefined;
  };

  // Look ahead from a thinking segment to find tools immediately driven by it (for single-line summary hint)
  const collectFollowingTools = (startIdx: number): ToolCallState[] => {
    const out: ToolCallState[] = [];
    for (let j = startIdx + 1; j < rawSegments.length; j++) {
      const s = rawSegments[j];
      if (s.type === 'thinking') break;
      if (s.type === 'tool') {
        const t = toolById.get(s.toolUseId);
        if (t && !PLAN_TOOL_NAMES.has(t.toolName)) {
          out.push(t);
        }
      }
    }
    return out;
  };

  const starts = msg.plan?.items.length ? taskBoundaries(rawSegments, toolById, msg.plan) : undefined;
  if (starts?.size === 0) blocks.push({ kind: 'task', key: `${msg.id}:plan` });

  rawSegments.forEach((seg, idx) => {
    const step = starts?.get(idx);
    if (step !== undefined) {
      flushGroup();
      hasPrecedingTextIntent = false;
      precedingThinkingText = undefined;
      blocks.push({ kind: 'task', key: `${msg.id}:task:${idx}`, step });
    }
    if (seg.type === 'tool') {
      const tool = toolById.get(seg.toolUseId);
      if (!tool) return;
      if (PLAN_TOOL_NAMES.has(tool.toolName) && msg.plan && !tool.isError &&
          (tool.status === 'completed' || tool.status === 'running')) {
        return;
      }
      // Remember tool renders as an inline memory notice with Edit / Undo (REQ-13)
      if (tool.toolName === 'Remember') {
        const notice = msg.memoryNotices?.find((n) => n.toolUseId === tool.toolUseId);
        if (notice) {
          flushGroup();
          blocks.push({ kind: 'memory', key: `${msg.id}:mem:${tool.toolUseId}`, notice });
          return;
        }
      }
      if (isGroupableTrajectoryTool(tool)) {
        pendingGroup.push(tool);
      } else {
        flushGroup();
        ensurePreActionIntent([tool], tool.toolUseId);
        blocks.push({
          kind: 'tool',
          key: `${msg.id}:tool:${tool.toolUseId}`,
          tool,
          fileChange: findMatchingFileChange(msg, tool),
        });
        hasPrecedingTextIntent = false;
        precedingThinkingText = undefined;
      }
      return;
    }

    flushGroup();

    if (seg.type === 'thinking') {
      if (!seg.text.trim()) return;
      const isLast = idx === rawSegments.length - 1;
      const isActive = Boolean(msg.isStreaming && isLast && !seg.isComplete);
      let durationLabel = '';
      if (seg.startedAt) {
        const end = isActive ? nowTick.value : seg.endedAt ?? seg.startedAt;
        const sec = Math.max(0.1, (end - seg.startedAt) / 1000);
        if (sec >= 0.3) {
          durationLabel = `${sec.toFixed(1)}s`;
        }
      }
      const followingTools = collectFollowingTools(idx);
      const summaryHint = isActive
        ? undefined
        : summarizeThinkingActionHint(seg.text, followingTools, locale.value) || undefined;
      precedingThinkingText = seg.text;
      blocks.push({
        kind: 'thinking',
        key: `${msg.id}:think:${idx}`,
        text: seg.text,
        durationLabel,
        summaryHint,
        isActive,
      });
    } else if (seg.type === 'text') {
      if (!seg.text.trim()) return;
      hasPrecedingTextIntent = true;
      blocks.push({
        kind: 'text',
        key: `${msg.id}:text:${idx}`,
        text: seg.text,
      });
    } else if (seg.type === 'steer') {
      hasPrecedingTextIntent = false;
      precedingThinkingText = undefined;
      blocks.push({
        kind: 'steer',
        key: `${msg.id}:steer:${seg.id}`,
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
  if (!n) return '0';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function formatCompactionTitle(notice: CompactionNotice): string {
  if (notice.level === 'L1') return t('compact.levelL1');
  if (notice.level === 'L2') return t('compact.levelL2');
  return t('compact.levelManual');
}

function formatCompactionDelta(notice: CompactionNotice): string {
  const savedPct =
    notice.beforeTokens > 0
      ? Math.max(0, Math.round(((notice.beforeTokens - notice.afterTokens) / notice.beforeTokens) * 100))
      : 0;
  return t('compact.tokensDelta', {
    before: formatTokens(notice.beforeTokens),
    after: formatTokens(notice.afterTokens),
    saved: savedPct,
  });
}

function openSettingsTab(tab: 'profiles' | 'execution' | 'security' | 'memory' | 'mcp' = 'profiles'): void {
  settingsInitialTab.value = tab;
  settingsOpen.value = true;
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
      case 'event:thinkingEnd': {
        flushStreamBuffers();
        const msg = activeSession.value.messages.find((m) => m.id === evt.payload.messageId);
        if (msg?.segments) {
          const last = msg.segments[msg.segments.length - 1];
          if (last && last.type === 'thinking') {
            last.isComplete = true;
            last.endedAt = Date.now();
          }
        }
        break;
      }
      case 'event:planUpdate': {
        const msg = activeSession.value.messages.find((m) => m.id === evt.payload.messageId);
        if (msg) {
          msg.plan = evt.payload.plan;
        }
        activeSession.value.activePlan = evt.payload.plan;
        scrollToBottomIfNear();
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
      case 'event:fileChangeReview': {
        const updated = evt.payload.change;
        for (const m of activeSession.value.messages) {
          if (!m.fileChanges) continue;
          const idx = m.fileChanges.findIndex((c) => c.id === updated.id);
          if (idx >= 0) {
            m.fileChanges[idx] = { ...m.fileChanges[idx], ...updated };
          }
        }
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
          msg.pauseNotice = evt.payload.pauseNotice;
          if (evt.payload.error) {
            showError(evt.payload.error);
          }
        }
        scrollToBottomIfNear();
        break;
      }
      case 'event:contextCompacted': {
        if (evt.payload.systemMessage) {
          const exists = activeSession.value.messages.some(
            (m) => m.id === evt.payload.systemMessage!.id,
          );
          if (!exists) {
            activeSession.value.messages.push(evt.payload.systemMessage);
          }
          scrollToBottomIfNear(true);
        } else if (evt.payload.messageId) {
          const msg = activeSession.value.messages.find((m) => m.id === evt.payload.messageId);
          if (msg) {
            if (!msg.compactions) msg.compactions = [];
            appendCompactionNotice(msg.compactions, evt.payload.notice);
          }
        }
        break;
      }
      case 'event:memoryUpdated':
        memoryState.value = evt.payload;
        break;
      case 'event:mcpUpdated':
        mcpState.value = evt.payload;
        break;
      case 'event:backgroundUpdated':
        backgroundProcesses.value = evt.payload.processes;
        break;
      case 'event:subAgentsUpdated':
        subAgents.value = evt.payload.subAgents;
        break;
      case 'event:backgroundExited': {
        const idx = backgroundProcesses.value.findIndex((p) => p.id === evt.payload.info.id);
        if (idx >= 0) backgroundProcesses.value[idx] = evt.payload.info;
        else backgroundProcesses.value.unshift(evt.payload.info);
        break;
      }
      case 'event:foregroundCommand':
        if (evt.payload.active) foregroundCommands.add(evt.payload.toolUseId);
        else foregroundCommands.delete(evt.payload.toolUseId);
        break;
      case 'event:memorySaved': {
        const msg = activeSession.value.messages.find((m) => m.id === evt.payload.messageId);
        if (msg) {
          if (!msg.memoryNotices) msg.memoryNotices = [];
          if (!msg.memoryNotices.some((n) => n.itemId === evt.payload.notice.itemId && n.toolUseId === evt.payload.notice.toolUseId)) {
            msg.memoryNotices.push(evt.payload.notice);
          }
        }
        break;
      }
      case 'event:queueUpdated':
        messageQueue.value = evt.payload;
        break;
      case 'event:steerInjected': {
        flushStreamBuffers();
        const msg = activeSession.value.messages.find((m) => m.id === evt.payload.messageId);
        if (msg) {
          if (!msg.segments) msg.segments = [];
          const last = msg.segments[msg.segments.length - 1];
          if (last && last.type === 'thinking' && !last.isComplete) {
            last.isComplete = true;
            last.endedAt = Date.now();
          }
          if (!msg.segments.some((s) => s.type === 'steer' && s.id === evt.payload.segment.id)) {
            msg.segments.push(evt.payload.segment);
          }
        }
        scrollToBottomIfNear(true);
        break;
      }
      case 'event:budgetUpdated':
        executionBudget.value = evt.payload;
        break;
      case 'event:policyUpdated':
        securityPolicy.value = evt.payload;
        break;
      case 'event:thinkingPrefsUpdated':
        thinkingPreferences.value = evt.payload;
        break;
      case 'event:modelSwitched': {
        const { sessionId, message } = evt.payload;
        const session = activeSession.value;
        if (session.id !== sessionId || session.messages.some(m => m.id === message.id)) break;
        session.selectedModel = message.modelSwitch?.to;
        session.messages.push(message);
        scrollToBottomIfNear(true);
        break;
      }
      case 'event:sessionsUpdated': {
        sessions.value = evt.payload.sessions;
        if (evt.payload.activeSession) activeSession.value = evt.payload.activeSession;
        const current = sessions.value.find(s => s.id === activeSession.value.id);
        if (current) activeSession.value.title = current.title;
        break;
      }
      case 'event:profilesUpdated':
        profiles.value = evt.payload.profiles;
        activeProfileId.value = evt.payload.activeProfileId;
        break;
      case 'event:localeUpdated':
        setLocale(evt.payload.locale);
        break;
      case 'event:openSettings':
        openSettingsTab('profiles');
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
    executionBudget.value = state.executionBudget ?? { ...DEFAULT_EXECUTION_BUDGET };
    thinkingPreferences.value = state.thinkingPreferences ?? { ...DEFAULT_THINKING_PREFERENCES };
    ideContext.value = state.ideContext;
    sessions.value = state.sessions;
    activeSession.value = state.activeSession;
    isRunning.value = state.isRunning;
    if (state.messageQueue) {
      messageQueue.value = state.messageQueue;
    }
    if (state.memory) {
      memoryState.value = state.memory;
    }
    if (state.mcp) {
      mcpState.value = state.mcp;
    }
    if (state.background) {
      backgroundProcesses.value = state.background;
    }
    if (state.subAgents) {
      subAgents.value = state.subAgents;
    }
    scrollToBottomIfNear(true);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
});

onUnmounted(() => {
  if (promptSyncRaf !== null) cancelAnimationFrame(promptSyncRaf);
  if (scrollIdleTimer) clearTimeout(scrollIdleTimer);
  unsubEvents?.();
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
  }
  if (tickTimer) {
    clearInterval(tickTimer);
  }
});

async function handleSend(
  text: string,
  context: AttachedContext,
  images?: ImageAttachment[],
): Promise<void> {
  errorBanner.value = null;
  try {
    await rpc('chat:send', { text, context, images });
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function handleSteer(text: string, context: AttachedContext): Promise<void> {
  errorBanner.value = null;
  try {
    await rpc('chat:steer', { text, context });
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function runQueueRpc<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

async function handleQueueUpdate(id: string, text: string): Promise<void> {
  const state = await runQueueRpc(() => rpc('queue:update', { id, text }));
  if (state) messageQueue.value = state;
}

async function handleQueueRemove(item: QueuedMessage): Promise<void> {
  const res = await runQueueRpc(() => rpc('queue:remove', { id: item.id }));
  if (!res) return;
  messageQueue.value = res.state;
  // Cancelled queue items are back-filled into the input box so nothing typed is lost
  if (res.removed) {
    composerRef.value?.setDraft(res.removed.text);
  }
}

async function handleQueueReorder(orderedIds: string[]): Promise<void> {
  // Optimistic local reorder for snappy drag & drop
  const byId = new Map(messageQueue.value.items.map((i) => [i.id, i]));
  messageQueue.value = {
    ...messageQueue.value,
    items: orderedIds.map((id) => byId.get(id)).filter((i): i is QueuedMessage => Boolean(i)),
  };
  const state = await runQueueRpc(() => rpc('queue:reorder', { orderedIds }));
  if (state) messageQueue.value = state;
}

async function handleQueueResume(): Promise<void> {
  const state = await runQueueRpc(() => rpc('queue:resume'));
  if (state) messageQueue.value = state;
}

async function handleQueuePause(): Promise<void> {
  const state = await runQueueRpc(() => rpc('queue:pause'));
  if (state) messageQueue.value = state;
}

async function handleQueueClear(): Promise<void> {
  const state = await runQueueRpc(() => rpc('queue:clear'));
  if (state) messageQueue.value = state;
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

function handleAskAboutDiff(prompt: string): void {
  composerRef.value?.setDraft(prompt);
}

/** Context labels not already represented by a semantic code-reference chip (REQ-08). */
function visibleContextLabels(msg: ChatMessage): string[] {
  const labels = msg.attachedContextLabel ?? [];
  if (!msg.attachedSnippets?.length) return labels;
  const covered = new Set(msg.attachedSnippets.map((s) => `${s.relativePath}:${s.startLine}-${s.endLine}`));
  return labels.filter((l) => !covered.has(l));
}

async function handleSendBackgroundLogs(info: BackgroundProcessInfo): Promise<void> {
  try {
    const res = await rpc('bg:logs', { id: info.id, lines: 120 });
    const prompt = t('bg.fixPrompt', {
      command: info.command,
      code: String(info.exitCode ?? info.signal ?? '?'),
    }) + `\n\n\`\`\`\n${res.text.slice(-12_000)}\n\`\`\``;
    await handleSend(prompt, {});
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function handleMemorySessionToggle(id: string, excluded: boolean): Promise<void> {
  try {
    memoryState.value = await rpc('memory:setSessionExcluded', { id, excluded });
    activeSession.value.memoryExcluded = memoryState.value.sessionExcluded;
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function handleMemoryOpenSource(id: string): Promise<void> {
  try {
    await rpc('memory:openSource', { id });
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

function findNotice(itemId: string): MemoryNotice | undefined {
  for (const m of activeSession.value.messages) {
    const n = m.memoryNotices?.find((x) => x.itemId === itemId);
    if (n) return n;
  }
  return undefined;
}

function findNoticeMessageId(itemId: string): string | undefined {
  return activeSession.value.messages.find((m) => m.memoryNotices?.some((x) => x.itemId === itemId))?.id;
}

async function handleMemoryUndo(itemId: string): Promise<void> {
  const messageId = findNoticeMessageId(itemId);
  if (!messageId) return;
  try {
    memoryState.value = await rpc('memory:undoNotice', { messageId, itemId });
    const notice = findNotice(itemId);
    if (notice) notice.undone = true;
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function handleMemoryEdit(itemId: string, content: string): Promise<void> {
  const messageId = findNoticeMessageId(itemId);
  if (!messageId) return;
  try {
    const res = await rpc('memory:editNotice', { messageId, itemId, content });
    memoryState.value = res.state;
    const notice = findNotice(itemId);
    if (notice) {
      notice.content = content;
      if (res.itemId) notice.itemId = res.itemId;
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function handleNewSession(): Promise<void> {
  const res = await rpc('session:new');
  sessions.value = res.sessions;
  activeSession.value = res.activeSession;
}

async function handleSelectSession(id: string, workspaceKey?: string): Promise<void> {
  const res = await rpc('session:select', { id, workspaceKey });
  activeSession.value = res.activeSession;
  scrollToBottomIfNear(true);
}

async function handleForkSession(
  id: string,
  workspaceKey?: string,
  upToMessageId?: string,
): Promise<void> {
  const res = await rpc('session:fork', { id, workspaceKey, upToMessageId });
  sessions.value = res.sessions;
  activeSession.value = res.activeSession;
  scrollToBottomIfNear(true);
}

async function handleDeleteSession(id: string, workspaceKey?: string): Promise<void> {
  const res = await rpc('session:delete', { id, workspaceKey });
  sessions.value = res.sessions;
  activeSession.value = res.activeSession;
}

async function handleDeleteBatchSessions(
  items: Array<{ id: string; workspaceKey?: string }>,
): Promise<void> {
  const res = await rpc('session:deleteBatch', { items });
  sessions.value = res.sessions;
  activeSession.value = res.activeSession;
}

async function handleChangeApprovalMode(mode: CanonicalApprovalMode): Promise<void> {
  securityPolicy.value = await rpc('policy:update', { approvalMode: mode });
}

async function handleToggleApprovalMode(): Promise<void> {
  const order: CanonicalApprovalMode[] = ['plan', 'default', 'accept-edits', 'strict'];
  const cur =
    securityPolicy.value.approvalMode === 'silent-safe'
      ? 'accept-edits'
      : securityPolicy.value.approvalMode === 'strict-confirm'
        ? 'strict'
        : securityPolicy.value.approvalMode;
  const idx = order.indexOf(cur);
  const next = order[(idx + 1) % order.length];
  await handleChangeApprovalMode(next);
}

async function handleChangeReasoningEffort(effort: ReasoningEffort): Promise<void> {
  thinkingPreferences.value = { ...thinkingPreferences.value, reasoningEffort: effort };
  try {
    thinkingPreferences.value = await rpc('thinking:update', { reasoningEffort: effort });
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function handleUpdateLocale(nextLocale: Locale): Promise<void> {
  setLocale(nextLocale);
  try {
    await rpc('locale:update', { locale: nextLocale });
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function handleCompact(focus?: string): Promise<void> {
  if (isRunning.value || isCompacting.value) return;
  isCompacting.value = true;
  errorBanner.value = null;
  try {
    const res = await rpc('chat:compact', focus ? { focus } : undefined, 60_000);
    if (!res.compacted) {
      showError(res.message || t('compact.nothingToCompact'));
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    isCompacting.value = false;
  }
}

async function handleContinuePaused(): Promise<void> {
  if (isRunning.value || !hasActiveProfile.value) return;
  await handleSend(t('pause.continuePrompt'), {});
}

async function handleSlashCommand(cmd: string, arg?: string): Promise<void> {
  switch (cmd) {
    case 'compact':
      await handleCompact(arg);
      break;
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
      openSettingsTab('profiles');
      break;
    case 'memory':
      openSettingsTab('memory');
      break;
    case 'mcp':
      openSettingsTab('mcp');
      break;
    case 'mode': {
      const target = arg?.trim().toLowerCase();
      if (target === 'plan' || target === 'default' || target === 'accept-edits' || target === 'strict') {
        await handleChangeApprovalMode(target);
      } else {
        await handleToggleApprovalMode();
      }
      break;
    }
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
      @delete-batch="handleDeleteBatchSessions"
      @sessions-refreshed="(list) => (sessions = list)"
      @title-updated="
        (id, title) => {
          if (activeSession.id === id) activeSession.title = title;
        }
      "
      @open-settings="settingsOpen = true"
    />

    <!-- Compacting Status Banner -->
    <div
      v-if="isCompacting"
      class="px-3 py-1.5 text-xs border-b flex items-center gap-2 shrink-0"
      :style="{
        backgroundColor: 'var(--vc-brand-soft)',
        borderColor: 'var(--vc-brand-border)',
        color: 'var(--vc-fg)',
      }"
    >
      <Loader2 class="w-3.5 h-3.5 animate-spin shrink-0" :style="{ color: 'var(--vc-brand)' }" />
      <span>{{ t('compact.running') }}</span>
    </div>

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
        :class="{ 'pr-6': promptNavItems.length > 2 }"
        @scroll="onScroll"
      >
      <!-- Loaded Memory Indicator (REQ-13) -->
      <MemoryBanner
        :state="memoryState"
        :excluded="activeSession.memoryExcluded ?? []"
        @toggle-session="handleMemorySessionToggle"
        @manage="openSettingsTab('memory')"
        @open-source="handleMemoryOpenSource"
      />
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
        <div v-if="msg.role === 'user'" class="group" :class="{ 'vc-cv': longConversation }" :data-user-msg="msg.id">
          <div
            class="rounded-xl px-3.5 py-2.5 text-[13px] border relative"
            :style="{
              backgroundColor: 'var(--vc-bg-user)',
              borderColor: 'var(--vc-border-subtle)',
            }"
          >
            <div v-if="msg.attachedImages?.length" class="flex flex-wrap gap-1.5 mb-1.5" data-testid="user-images">
              <button
                v-for="(img, imgIdx) in msg.attachedImages"
                :key="img.id"
                type="button"
                class="w-16 h-16 rounded-md border overflow-hidden cursor-zoom-in"
                :style="{ borderColor: 'var(--vc-border)' }"
                :title="`${img.name ?? ''} ${img.width ?? ''}×${img.height ?? ''}`"
                @click="openAttachmentLightbox(msg, imgIdx)"
              >
                <img :src="attachmentSrc(img)" :alt="img.name" class="w-full h-full object-cover" />
              </button>
            </div>
            <div
              v-if="msg.imageNotice"
              class="flex items-center gap-1 mb-1.5 text-[11px]"
              :style="{ color: 'var(--vc-warn)' }"
            >
              <AlertTriangle class="w-3 h-3 shrink-0" />
              <span>{{
                msg.imageNotice.startsWith('unsupported')
                  ? t('image.notSentUnsupported', { model: msg.imageNotice.split(':').slice(1).join(':') })
                  : t('image.notSentTooLarge')
              }}</span>
            </div>
            <div v-if="msg.attachedSnippets?.length" class="flex flex-col items-start gap-1 mb-1.5">
              <CodeRefChip v-for="snip in msg.attachedSnippets" :key="snip.id" :snippet="snip" />
            </div>
            <div v-if="visibleContextLabels(msg).length" class="flex flex-wrap gap-1 mb-1.5">
              <span
                v-for="label in visibleContextLabels(msg)"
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

        <!-- System Compaction Notice -->
        <div
          v-else-if="msg.role === 'system'"
          class="rounded-lg border px-3 py-2 text-xs space-y-1.5"
          :class="{ 'vc-cv': longConversation }"
          :style="{
            borderColor: 'var(--vc-border)',
            backgroundColor: 'var(--vc-bg-subtle)',
          }"
        >
          <template v-if="msg.compactions && msg.compactions.length > 0">
            <div
              v-for="(comp, cIdx) in msg.compactions"
              :key="`${msg.id}:c:${cIdx}`"
              class="space-y-1.5"
            >
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-1.5 min-w-0">
                  <Layers class="w-3.5 h-3.5 shrink-0" :style="{ color: 'var(--vc-brand)' }" />
                  <span class="font-medium truncate">{{ formatCompactionTitle(comp) }}</span>
                  <span class="font-mono text-[11px]" :style="{ color: 'var(--vc-fg-muted)' }">
                    {{ formatCompactionDelta(comp) }}
                  </span>
                </div>
                <button
                  v-if="comp.summaryPreview"
                  type="button"
                  class="text-[10.5px] shrink-0 cursor-pointer hover:underline"
                  :style="{ color: 'var(--vc-link)' }"
                  @click="expandedCompactions[`${msg.id}:${cIdx}`] = !expandedCompactions[`${msg.id}:${cIdx}`]"
                >
                  {{
                    expandedCompactions[`${msg.id}:${cIdx}`]
                      ? t('compact.hideSummary')
                      : t('compact.viewSummary')
                  }}
                </button>
              </div>
              <pre
                v-if="comp.summaryPreview && expandedCompactions[`${msg.id}:${cIdx}`]"
                class="p-2 rounded-md font-mono text-[11px] whitespace-pre-wrap leading-relaxed max-h-48 overflow-y-auto"
                :style="{ backgroundColor: 'var(--vc-code-bg)', color: 'var(--vc-fg-muted)' }"
              >{{ comp.summaryPreview }}</pre>
            </div>
          </template>
          <div v-else class="text-[11.5px]" :style="{ color: 'var(--vc-fg-muted)' }">
            {{ msg.content }}
          </div>
        </div>

        <!-- Assistant Turn (Interleaved Chronological Timeline) -->
        <HistoryTurn v-else class="group/assistant space-y-2.5" :virtual="longConversation && !msg.isStreaming">
          <template v-for="block in buildRenderBlocks(msg)" :key="block.key">
            <TaskChecklist
              v-if="block.kind === 'task' && msg.plan"
              :plan="msg.plan"
              :step="block.step"
              :is-streaming="msg.isStreaming"
            />
            <!-- Streaming & Auto-Collapsing Thinking Chain -->
            <ThinkingBlock
              v-else-if="block.kind === 'thinking'"
              :text="block.text"
              :duration-label="block.durationLabel"
              :summary-hint="block.summaryHint"
              :is-active="block.isActive"
              :display-mode="thinkingPreferences.displayMode"
            />

            <!-- Guaranteed Pre-Action Intent Banner above Tool Calls -->
            <div
              v-else-if="block.kind === 'intent'"
              class="flex items-start gap-1.5 px-1.5 pt-0.5 text-[12px] leading-snug"
              :style="{ color: 'var(--vc-fg-muted)' }"
            >
              <Compass
                class="w-3.5 h-3.5 shrink-0 mt-0.5 opacity-70"
                :style="{ color: 'var(--vc-brand)' }"
              />
              <span class="break-words">{{ block.text }}</span>
            </div>

            <!-- Compact Multi-Step Execution Trajectory (Read/Glob/Grep/Bash/Edit mixed) -->
            <ToolGroupRow
              v-else-if="block.kind === 'toolGroup'"
              :tools="block.tools"
              :file-changes="msg.fileChanges"
              :now-tick="nowTick"
              @respond-approval="handleRespondApproval"
              @open-diff="handleOpenDiff"
            />

            <!-- Single Tool Call Row (Edit/Write/Bash/Single Read/Approval Card) -->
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

            <!-- Inline Memory Saved Notice with Edit / Undo (REQ-13) -->
            <MemoryNoticeRow
              v-else-if="block.kind === 'memory'"
              :notice="block.notice"
              @undo="handleMemoryUndo"
              @edit="handleMemoryEdit"
            />

            <!-- Real-time Steering Injection Node (REQ-03) -->
            <div
              v-else-if="block.kind === 'steer'"
              class="flex items-start gap-1.5 rounded-md border-l-2 px-2 py-1.5 text-[12px] leading-snug"
              :style="{
                borderColor: 'var(--vc-brand)',
                backgroundColor: 'var(--vc-brand-soft)',
                color: 'var(--vc-fg)',
              }"
              data-testid="steer-node"
            >
              <Navigation class="w-3.5 h-3.5 shrink-0 mt-0.5" :style="{ color: 'var(--vc-brand)' }" />
              <span class="break-words whitespace-pre-wrap">
                <span class="font-medium" :style="{ color: 'var(--vc-brand)' }">{{ t('queue.steerInjected') }}</span>
                {{ block.text }}
              </span>
            </div>
          </template>

          <!-- Auto-Compaction Inline Notices (L1 / L2 Keep-Alive) -->
          <div
            v-if="msg.compactions && msg.compactions.length > 0"
            class="space-y-1"
          >
            <div
              v-for="(comp, cIdx) in msg.compactions"
              :key="`${msg.id}:ac:${cIdx}`"
              class="rounded-md border px-2.5 py-1.5 text-[11px] space-y-1"
              :style="{
                borderColor: 'var(--vc-border-subtle)',
                backgroundColor: 'var(--vc-bg-subtle)',
                color: 'var(--vc-fg-muted)',
              }"
            >
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-1.5 min-w-0">
                  <Layers class="w-3 h-3 shrink-0" :style="{ color: 'var(--vc-brand)' }" />
                  <span class="font-medium" :style="{ color: 'var(--vc-fg)' }">
                    {{ formatCompactionTitle(comp) }}
                  </span>
                  <span class="font-mono truncate">{{ formatCompactionDelta(comp) }}</span>
                </div>
                <button
                  v-if="comp.summaryPreview"
                  type="button"
                  class="text-[10.5px] shrink-0 cursor-pointer hover:underline"
                  :style="{ color: 'var(--vc-link)' }"
                  @click="expandedCompactions[`${msg.id}:ac:${cIdx}`] = !expandedCompactions[`${msg.id}:ac:${cIdx}`]"
                >
                  {{
                    expandedCompactions[`${msg.id}:ac:${cIdx}`]
                      ? t('compact.hideSummary')
                      : t('compact.viewSummary')
                  }}
                </button>
              </div>
              <pre
                v-if="comp.summaryPreview && expandedCompactions[`${msg.id}:ac:${cIdx}`]"
                class="p-2 rounded font-mono text-[10.5px] whitespace-pre-wrap leading-relaxed max-h-40 overflow-y-auto"
                :style="{ backgroundColor: 'var(--vc-code-bg)', color: 'var(--vc-fg-muted)' }"
              >{{ comp.summaryPreview }}</pre>
            </div>
          </div>

          <!-- Pause / Circuit-Breaker / Budget Intervention Banner -->
          <div
            v-if="msg.pauseNotice"
            class="rounded-lg border px-3 py-2.5 text-xs space-y-2"
            :style="{
              borderColor: 'var(--vc-warn)',
              backgroundColor: 'var(--vc-warn-soft)',
            }"
          >
            <div class="flex items-start gap-2">
              <AlertTriangle
                class="w-4 h-4 shrink-0 mt-0.5"
                :style="{ color: 'var(--vc-warn)' }"
              />
              <div class="min-w-0 flex-1 space-y-1">
                <div class="font-semibold" :style="{ color: 'var(--vc-fg)' }">
                  {{
                    msg.pauseNotice.kind === 'loop-breaker'
                      ? t('pause.loopTitle')
                      : msg.pauseNotice.kind === 'budget-turns'
                        ? t('pause.budgetTurnsTitle')
                        : t('pause.budgetTokensTitle')
                  }}
                </div>
                <div class="text-[11.5px] leading-snug" :style="{ color: 'var(--vc-fg)' }">
                  {{ msg.pauseNotice.reason }}
                </div>
                <div
                  v-if="msg.pauseNotice.detail"
                  class="font-mono text-[10.5px] px-2 py-1 rounded break-words"
                  :style="{ backgroundColor: 'var(--vc-code-bg)', color: 'var(--vc-fg-muted)' }"
                >
                  {{ msg.pauseNotice.detail }}
                </div>
                <div class="text-[11px]" :style="{ color: 'var(--vc-fg-muted)' }">
                  {{
                    msg.pauseNotice.kind === 'loop-breaker'
                      ? t('pause.loopHint')
                      : t('pause.budgetHint')
                  }}
                </div>
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-1.5 pl-6">
              <button
                v-if="msg.pauseNotice.kind !== 'loop-breaker'"
                type="button"
                class="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-40"
                :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
                :disabled="isRunning || !hasActiveProfile"
                @click="handleContinuePaused"
              >
                <Play class="w-3 h-3" />
                <span>{{ t('pause.continueBtn') }}</span>
              </button>
              <button
                v-else
                type="button"
                class="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer transition-opacity hover:opacity-90"
                :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
                @click="composerRef?.focusInput()"
              >
                <span>{{ t('pause.guideBtn') }}</span>
              </button>
              <button
                type="button"
                class="inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] vc-hover cursor-pointer"
                :style="{ borderColor: 'var(--vc-border)', color: 'var(--vc-fg)' }"
                @click="openSettingsTab('execution')"
              >
                <Settings2 class="w-3 h-3" />
                <span>{{ t('pause.settingsBtn') }}</span>
              </button>
            </div>
          </div>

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

          <!-- Per-file diff previews -->
          <DiffReviewCard
            v-if="msg.fileChanges && msg.fileChanges.length > 0"
            :changes="msg.fileChanges"
            @open-diff="handleOpenDiff"
            @ask="handleAskAboutDiff"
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
            <div class="flex items-center gap-1 shrink-0">
              <button
                v-if="!isRunning"
                type="button"
                class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded vc-hover cursor-pointer opacity-0 group-hover/assistant:opacity-80 hover:!opacity-100 shrink-0"
                :style="{ color: 'var(--vc-fg-muted)' }"
                :title="t('chat.forkFromHereTitle')"
                @click="handleForkSession(activeSession.id, activeSession.workspaceKey, msg.id)"
              >
                <GitBranch class="w-3 h-3" />
                <span>{{ t('chat.forkFromHere') }}</span>
              </button>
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
        </HistoryTurn>
      </template>
      </main>

      <!-- Prompt Navigation Dots (REQ-11) -->
      <PromptNavDots
        :items="promptNavItems"
        :active-id="activePromptId"
        :scrolling="isScrolling"
        @jump="jumpToPrompt"
        @top="jumpToTop"
        @latest="scrollToBottomIfNear(true)"
      />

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

    <MessageQueuePanel
      :queue="messageQueue"
      :is-running="isRunning"
      @update="handleQueueUpdate"
      @remove="handleQueueRemove"
      @reorder="handleQueueReorder"
      @resume="handleQueueResume"
      @pause="handleQueuePause"
      @clear="handleQueueClear"
    />

    <SubAgentsPanel :sub-agents="subAgents" @error="showError" />

    <BackgroundProcessBar
      :processes="backgroundProcesses"
      @send-logs="handleSendBackgroundLogs"
      @error="showError"
    />

    <Composer
      ref="composerRef"
      :ide-context="ideContext"
      :profiles="profiles"
      :active-profile-id="activeProfileId"
      :approval-mode="securityPolicy.approvalMode"
      :reasoning-effort="thinkingPreferences.reasoningEffort"
      :active-model-supports-reasoning="activeModelSupportsReasoning"
      :active-model-supports-vision="activeModelSupportsVision"
      :is-running="isRunning"
      :has-active-profile="hasActiveProfile"
      @send="handleSend"
      @steer="handleSteer"
      @abort="handleAbort"
      @toggle-approval-mode="handleToggleApprovalMode"
      @change-approval-mode="handleChangeApprovalMode"
      @change-reasoning-effort="handleChangeReasoningEffort"
      @slash-command="handleSlashCommand"
      @profiles-updated="
        (p, active) => {
          profiles = p;
          activeProfileId = active;
        }
      "
      @open-settings="openSettingsTab('profiles')"
    />

    <ImageLightbox
      v-if="lightbox"
      :images="lightbox.images"
      :start-index="lightbox.index"
      @close="lightbox = null"
    />

    <SettingsDrawer
      :open="settingsOpen"
      :initial-tab="settingsInitialTab"
      :locale="locale"
      :profiles="profiles"
      :active-profile-id="activeProfileId"
      :security-policy="securityPolicy"
      :execution-budget="executionBudget"
      :thinking-preferences="thinkingPreferences"
      :memory-state="memoryState"
      :mcp-state="mcpState"
      @close="settingsOpen = false"
      @locale-change="handleUpdateLocale"
      @profiles-updated="
        (p, active) => {
          profiles = p;
          activeProfileId = active;
        }
      "
      @policy-updated="(pol) => (securityPolicy = pol)"
      @budget-updated="(b) => (executionBudget = b)"
      @thinking-prefs-updated="(tp) => (thinkingPreferences = tp)"
      @memory-updated="(s) => (memoryState = s)"
      @mcp-updated="(s) => (mcpState = s)"
    />
  </div>
</template>
