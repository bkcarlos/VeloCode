<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { Brain, ChevronDown, ChevronRight, Sparkles } from 'lucide-vue-next';
import { DEFAULT_SECURITY_POLICY } from '@shared/defaults';
import type {
  ApprovalDecision,
  AttachedContext,
  ChatMessage,
  IdeContextState,
  ModelProfilePublic,
  SecurityPolicyConfig,
  SessionDetail,
  SessionSummary,
} from '@shared/types';
import { onExtensionEvent, rpc } from './bridge/vscodeApi';
import ChangedFilesBar from './components/ChangedFilesBar.vue';
import Composer from './components/Composer.vue';
import MarkdownView from './components/MarkdownView.vue';
import SettingsDrawer from './components/SettingsDrawer.vue';
import ToolCallCard from './components/ToolCallCard.vue';
import TopBar from './components/TopBar.vue';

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

const scrollContainerRef = ref<HTMLElement | null>(null);
const composerRef = ref<InstanceType<typeof Composer> | null>(null);

const hasActiveProfile = computed(() => {
  const p = profiles.value.find((item) => item.id === activeProfileId.value);
  return Boolean(p && p.hasApiKey);
});

// rAF-batched streaming delta accumulator to prevent markdown re-parse jank
const pendingTextDeltas = new Map<string, string>();
const pendingThinkingDeltas = new Map<string, string>();
let rafId: number | null = null;

function flushStreamBuffers(): void {
  rafId = null;
  let updated = false;
  for (const [msgId, delta] of pendingTextDeltas.entries()) {
    const msg = activeSession.value.messages.find((m) => m.id === msgId);
    if (msg) {
      msg.content += delta;
      updated = true;
    }
  }
  pendingTextDeltas.clear();

  for (const [msgId, delta] of pendingThinkingDeltas.entries()) {
    const msg = activeSession.value.messages.find((m) => m.id === msgId);
    if (msg) {
      msg.thinking = (msg.thinking ?? '') + delta;
      updated = true;
    }
  }
  pendingThinkingDeltas.clear();

  if (updated) {
    scrollToBottomIfNear();
  }
}

function scheduleFlush(): void {
  if (rafId === null) {
    rafId = requestAnimationFrame(flushStreamBuffers);
  }
}

function scrollToBottomIfNear(force = false): void {
  void nextTick(() => {
    const el = scrollContainerRef.value;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (force || distanceFromBottom < 120) {
      el.scrollTop = el.scrollHeight;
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
        scrollToBottomIfNear();
        break;
      }
      case 'event:approvalRequest': {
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
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          flushStreamBuffers();
        }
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
});

async function handleSend(text: string, context: AttachedContext): Promise<void> {
  errorBanner.value = null;
  try {
    await rpc('chat:send', { text, context });
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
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

async function handleRewindTurn(msg: ChatMessage, turnId: string, checkpointUuid?: string): Promise<void> {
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
</script>

<template>
  <div class="relative flex flex-col h-full w-full overflow-hidden">
    <TopBar
      :sessions="sessions"
      :active-session-id="activeSession.id"
      :active-session-title="activeSession.title"
      :approval-mode="securityPolicy.approvalMode"
      :is-running="isRunning"
      @new-session="handleNewSession"
      @select-session="handleSelectSession"
      @fork-session="handleForkSession"
      @delete-session="handleDeleteSession"
      @toggle-approval-mode="handleToggleApprovalMode"
      @open-settings="settingsOpen = true"
    />

    <!-- Error Toast Banner -->
    <div
      v-if="errorBanner"
      class="px-3 py-1.5 text-xs border-b flex items-center justify-between gap-2 shrink-0"
      :style="{
        backgroundColor: 'rgba(248, 113, 113, 0.14)',
        borderColor: 'var(--vc-danger)',
        color: 'var(--vc-danger)',
      }"
    >
      <span class="break-words">{{ errorBanner }}</span>
      <button type="button" class="shrink-0 opacity-75 hover:opacity-100 cursor-pointer" @click="errorBanner = null">
        ✕
      </button>
    </div>

    <!-- Main Chat Stream -->
    <main ref="scrollContainerRef" class="flex-1 overflow-y-auto px-3 py-3 space-y-4">
      <!-- Minimal Empty State -->
      <div
        v-if="activeSession.messages.length === 0"
        class="h-full flex flex-col items-center justify-center text-center px-4 space-y-3 opacity-85"
      >
        <div
          class="w-10 h-10 rounded-xl flex items-center justify-center border"
          :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
        >
          <Sparkles class="w-5 h-5" :style="{ color: 'var(--vc-accent)' }" />
        </div>
        <div class="space-y-1">
          <div class="text-sm font-semibold">VeloCode</div>
          <p class="text-xs opacity-70 max-w-[260px] leading-relaxed">
            基于 Pi Agent SDK · 原生多协议 · 免弹窗安全审批 · 原生分屏 Diff 回滚
          </p>
        </div>
        <button
          v-if="!hasActiveProfile"
          type="button"
          class="px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer"
          :style="{ backgroundColor: 'var(--vc-accent)', color: 'var(--vc-accent-fg)' }"
          @click="settingsOpen = true"
        >
          配置 API Key 开始使用
        </button>
      </div>

      <!-- Messages -->
      <template v-for="msg in activeSession.messages" :key="msg.id">
        <!-- User Message -->
        <div v-if="msg.role === 'user'" class="space-y-1">
          <div
            class="rounded-lg px-3 py-2 text-[13px] border"
            :style="{
              backgroundColor: 'var(--vc-bg-elevated)',
              borderColor: 'var(--vc-border)',
            }"
          >
            <div v-if="msg.attachedContextLabel?.length" class="flex flex-wrap gap-1 mb-1.5">
              <span
                v-for="label in msg.attachedContextLabel"
                :key="label"
                class="px-1.5 py-0.5 rounded text-[10px] font-mono opacity-80"
                :style="{ backgroundColor: 'var(--vc-code-bg)' }"
              >
                {{ label }}
              </span>
            </div>
            <div class="whitespace-pre-wrap break-words">{{ msg.content }}</div>
          </div>
        </div>

        <!-- Assistant Message -->
        <div v-else class="space-y-2">
          <!-- Collapsible Thinking Block -->
          <div
            v-if="msg.thinking"
            class="rounded-md border text-xs overflow-hidden"
            :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'rgba(128,128,128,0.05)' }"
          >
            <button
              type="button"
              class="w-full flex items-center gap-1.5 px-2.5 py-1 text-left opacity-75 hover:opacity-100 cursor-pointer"
              @click="expandedThinking[msg.id] = !expandedThinking[msg.id]"
            >
              <component
                :is="expandedThinking[msg.id] ? ChevronDown : ChevronRight"
                class="w-3.5 h-3.5"
              />
              <Brain class="w-3.5 h-3.5" />
              <span>思考过程</span>
            </button>
            <div
              v-if="expandedThinking[msg.id]"
              class="px-2.5 py-2 border-t text-[11px] opacity-80 whitespace-pre-wrap font-mono max-h-56 overflow-y-auto"
              :style="{ borderColor: 'var(--vc-border)' }"
            >
              {{ msg.thinking }}
            </div>
          </div>

          <!-- Tool Calls & Inline Approvals -->
          <div v-if="msg.toolCalls && msg.toolCalls.length > 0" class="space-y-1.5">
            <ToolCallCard
              v-for="tool in msg.toolCalls"
              :key="tool.toolUseId"
              :tool="tool"
              @respond-approval="handleRespondApproval"
            />
          </div>

          <!-- Markdown Assistant Content -->
          <div v-if="msg.content" class="px-0.5">
            <MarkdownView :content="msg.content" />
          </div>
          <div v-else-if="msg.isStreaming" class="flex items-center gap-1.5 text-xs opacity-60 px-0.5">
            <span class="inline-block w-2 h-2 rounded-full animate-pulse" :style="{ backgroundColor: 'var(--vc-accent)' }" />
            <span>思考与执行中…</span>
          </div>

          <!-- Changed Files Diff & Rollback Bar -->
          <ChangedFilesBar
            v-if="msg.fileChanges && msg.fileChanges.length > 0"
            :changes="msg.fileChanges"
            :checkpoint-uuid="msg.checkpointUuid"
            @open-diff="handleOpenDiff"
            @revert-file="(changeId) => handleRevertFile(msg, changeId)"
            @rewind-turn="(turnId, cp) => handleRewindTurn(msg, turnId, cp)"
          />

          <!-- Subtle Model & Usage Footer -->
          <div
            v-if="!msg.isStreaming && (msg.modelId || msg.usage?.inputTokens || msg.usage?.outputTokens)"
            class="text-[10px] opacity-45 px-0.5 flex flex-wrap items-center gap-2 font-mono"
          >
            <span v-if="msg.modelId">{{ msg.modelId }}</span>
            <span v-if="msg.usage?.inputTokens">in {{ msg.usage.inputTokens }}</span>
            <span v-if="msg.usage?.outputTokens">out {{ msg.usage.outputTokens }}</span>
            <span v-if="msg.usage?.durationMs">{{ (msg.usage.durationMs / 1000).toFixed(1) }}s</span>
          </div>
        </div>
      </template>
    </main>

    <Composer
      ref="composerRef"
      :ide-context="ideContext"
      :profiles="profiles"
      :active-profile-id="activeProfileId"
      :is-running="isRunning"
      :has-active-profile="hasActiveProfile"
      @send="handleSend"
      @abort="handleAbort"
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
      :profiles="profiles"
      :active-profile-id="activeProfileId"
      :security-policy="securityPolicy"
      @close="settingsOpen = false"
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
