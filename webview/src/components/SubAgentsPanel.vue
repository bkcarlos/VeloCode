<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import {
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitMerge,
  Layers,
  Loader2,
  Square,
  Trash2,
  X,
} from 'lucide-vue-next';
import type { SubAgentInfo } from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  subAgents: SubAgentInfo[];
}>();

const emit = defineEmits<{
  error: [message: string];
}>();

const expanded = ref(false);
const selectedId = ref<string | null>(null);
const busyId = ref<string | null>(null);
const nowTick = ref(Date.now());
let timer: ReturnType<typeof setInterval> | null = null;

const runningCount = computed(() => props.subAgents.filter((a) => a.status === 'running').length);
const pendingWorktreeCount = computed(
  () => props.subAgents.filter((a) => a.worktreeStatus === 'active' && a.changedFiles.length > 0).length,
);

const selectedAgent = computed(
  () => props.subAgents.find((a) => a.id === selectedId.value) ?? null,
);

function formatDuration(a: SubAgentInfo): string {
  const end = a.endedAt ?? nowTick.value;
  const sec = Math.max(0, (end - a.startedAt) / 1000);
  return `${sec.toFixed(1)}s`;
}

function statusColor(a: SubAgentInfo): string {
  if (a.status === 'running') return 'var(--vc-brand)';
  if (a.status === 'completed') return 'var(--vc-success)';
  return 'var(--vc-danger)';
}

async function togglePaused(agent: SubAgentInfo): Promise<void> {
  try {
    await rpc('subagent:setPaused', { id: agent.id, paused: !agent.paused });
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  }
}

async function cancelAgent(id: string): Promise<void> {
  try {
    await rpc('subagent:cancel', { id });
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  }
}

async function mergeWorktree(id: string): Promise<void> {
  busyId.value = id;
  try {
    const res = await rpc('subagent:merge', { id });
    if (!res.merged) emit('error', res.message);
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    busyId.value = null;
  }
}

async function discardWorktree(id: string): Promise<void> {
  busyId.value = id;
  try {
    await rpc('subagent:discard', { id });
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    busyId.value = null;
  }
}

async function clearFinished(): Promise<void> {
  try {
    await rpc('subagent:clear');
    if (selectedId.value && !props.subAgents.some((a) => a.id === selectedId.value)) {
      selectedId.value = null;
    }
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  }
}

onMounted(() => {
  timer = setInterval(() => {
    if (runningCount.value > 0) nowTick.value = Date.now();
  }, 500);
});

onUnmounted(() => {
  if (timer) clearInterval(timer);
});
</script>

<template>
  <div
    v-if="subAgents.length > 0"
    class="mx-2.5 mb-1.5 rounded-lg border text-xs overflow-hidden shrink-0"
    :style="{
      borderColor: runningCount > 0 ? 'var(--vc-brand-border)' : 'var(--vc-border)',
      backgroundColor: 'var(--vc-bg-elevated)',
    }"
  >
    <!-- Header Bar -->
    <div class="flex items-center justify-between gap-2 px-2.5 py-1.5">
      <button
        type="button"
        class="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
        @click="expanded = !expanded"
      >
        <ChevronDown v-if="expanded" class="w-3.5 h-3.5 opacity-60 shrink-0" />
        <ChevronRight v-else class="w-3.5 h-3.5 opacity-60 shrink-0" />
        <Loader2
          v-if="runningCount > 0"
          class="w-3.5 h-3.5 animate-spin shrink-0"
          :style="{ color: 'var(--vc-brand)' }"
        />
        <Layers v-else class="w-3.5 h-3.5 opacity-70 shrink-0" />
        <span class="font-medium truncate">
          {{ t('subagent.panelTitle', { total: subAgents.length, running: runningCount }) }}
        </span>
        <span
          v-if="pendingWorktreeCount > 0"
          class="px-1.5 py-0.2 rounded text-[10px] shrink-0"
          :style="{ backgroundColor: 'var(--vc-brand-soft)', color: 'var(--vc-brand)' }"
        >
          {{ t('subagent.pendingMerge', { count: pendingWorktreeCount }) }}
        </span>
      </button>

      <button
        v-if="runningCount < subAgents.length"
        type="button"
        class="p-0.5 rounded vc-hover cursor-pointer opacity-65 hover:opacity-100"
        :title="t('subagent.clearFinished')"
        @click="clearFinished"
      >
        <Trash2 class="w-3 h-3" />
      </button>
    </div>

    <!-- Expanded Sub-Agent List & Drill-Down -->
    <div
      v-if="expanded"
      class="border-t max-h-60 overflow-y-auto divide-y"
      :style="{ borderColor: 'var(--vc-border-subtle)' }"
    >
      <div
        v-for="agent in subAgents"
        :key="agent.id"
        class="px-2.5 py-1.5 space-y-1"
        :style="{ borderColor: 'var(--vc-border-subtle)' }"
      >
        <div class="flex items-center justify-between gap-2">
          <button
            type="button"
            class="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
            @click="selectedId = selectedId === agent.id ? null : agent.id"
          >
            <span
              class="w-2 h-2 rounded-full shrink-0"
              :class="{ 'vc-dot-running': agent.status === 'running' && !agent.paused }"
              :style="{ backgroundColor: statusColor(agent) }"
            />
            <span class="font-medium truncate">{{ agent.title }}</span>
            <span
              v-if="agent.mode === 'worktree'"
              class="inline-flex items-center gap-0.5 px-1 rounded text-[9.5px] font-mono shrink-0"
              :style="{ backgroundColor: 'var(--vc-bg)', color: 'var(--vc-fg-muted)' }"
            >
              <GitBranch class="w-2.5 h-2.5" />
              worktree
            </span>
            <span class="text-[10px] font-mono shrink-0" :style="{ color: 'var(--vc-fg-faint)' }">
              {{ t('subagent.stepsAndTime', { steps: agent.toolCallCount, duration: formatDuration(agent) }) }}
            </span>
          </button>

          <div class="flex items-center gap-1 shrink-0">
            <button v-if="agent.status === 'running'" type="button" class="vc-hover text-[10px] px-1"
              @click="togglePaused(agent)">{{ agent.paused ? t('queue.resumeNow') : t('subagent.pause') }}</button>
            <button
              v-if="agent.status === 'running'"
              type="button"
              class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] vc-hover cursor-pointer"
              :style="{ borderColor: 'var(--vc-border)', color: 'var(--vc-danger)' }"
              @click="cancelAgent(agent.id)"
            >
              <Square class="w-2.5 h-2.5" />
              <span>{{ t('subagent.stop') }}</span>
            </button>

            <template v-else-if="agent.worktreeStatus === 'active' && agent.changedFiles.length > 0">
              <button
                type="button"
                class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium cursor-pointer transition-opacity hover:opacity-90"
                :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
                :disabled="busyId === agent.id"
                @click="mergeWorktree(agent.id)"
              >
                <GitMerge class="w-2.5 h-2.5" />
                <span>{{ t('subagent.merge', { count: agent.changedFiles.length }) }}</span>
              </button>
              <button
                type="button"
                class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] vc-hover cursor-pointer"
                :style="{ borderColor: 'var(--vc-border)', color: 'var(--vc-fg-muted)' }"
                :disabled="busyId === agent.id"
                @click="discardWorktree(agent.id)"
              >
                <X class="w-2.5 h-2.5" />
                <span>{{ t('subagent.discard') }}</span>
              </button>
            </template>

            <span
              v-else-if="agent.worktreeStatus === 'merged'"
              class="inline-flex items-center gap-0.5 text-[10px]"
              :style="{ color: 'var(--vc-success)' }"
            >
              <Check class="w-3 h-3" />
              {{ t('subagent.merged') }}
            </span>
          </div>
        </div>

        <!-- Drill-down Detail Drawer for Selected Sub-Agent -->
        <div
          v-if="selectedAgent && selectedAgent.id === agent.id"
          class="pl-3.5 pt-1 space-y-1 text-[11px]"
          :style="{ color: 'var(--vc-fg-muted)' }"
        >
          <div class="text-[10.5px] opacity-85 break-words">{{ agent.goal }}</div>
          <div v-if="agent.changedFiles.length > 0" class="font-mono text-[10px] break-all">
            {{ t('subagent.changedFiles') }}: {{ agent.changedFiles.join(', ') }}
          </div>
          <div
            v-if="agent.logs.length > 0"
            class="rounded px-2 py-1 font-mono text-[10px] max-h-24 overflow-y-auto space-y-0.5"
            :style="{ backgroundColor: 'var(--vc-code-bg)' }"
          >
            <div v-for="(log, idx) in agent.logs.slice(-15)" :key="idx" class="truncate">
              <span class="opacity-60">[{{ log.kind }}]</span> {{ log.label }}
            </div>
          </div>
          <div
            v-if="agent.summary"
            class="rounded px-2 py-1 text-[10.5px] whitespace-pre-wrap max-h-28 overflow-y-auto"
            :style="{ backgroundColor: 'var(--vc-bg)' }"
          >
            {{ agent.summary }}
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
