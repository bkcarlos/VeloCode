<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  RotateCw,
  ScrollText,
  Send,
  Server,
  Square,
  X,
} from 'lucide-vue-next';
import type { BackgroundProcessInfo } from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  processes: BackgroundProcessInfo[];
}>();

const emit = defineEmits<{
  sendLogs: [info: BackgroundProcessInfo];
  error: [message: string];
}>();

const expanded = ref(false);
const logsFor = ref<string | null>(null);
const logText = ref('');
const logRef = ref<HTMLElement[] | HTMLElement | null>(null);
let logTimer: ReturnType<typeof setInterval> | null = null;
const nowTick = ref(Date.now());
let clockTimer: ReturnType<typeof setInterval> | null = null;

function logEl(): HTMLElement | null {
  return Array.isArray(logRef.value) ? (logRef.value[0] ?? null) : logRef.value;
}

const running = computed(() => props.processes.filter((p) => p.status === 'running'));
const failed = computed(() => props.processes.filter((p) => p.status === 'failed'));
const allPorts = computed(() => Array.from(new Set(running.value.flatMap((p) => p.ports))));

// Auto-expand when something crashes so the user notices immediately
watch(
  () => failed.value.map((p) => p.id).join(','),
  (ids, prev) => {
    if (ids && ids !== prev) expanded.value = true;
  },
);

watch(
  () => running.value.length > 0,
  (hasRunning) => {
    if (hasRunning && !clockTimer) {
      clockTimer = setInterval(() => (nowTick.value = Date.now()), 1000);
    } else if (!hasRunning && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  },
  { immediate: true },
);

function uptime(p: BackgroundProcessInfo): string {
  const end = p.endedAt ?? nowTick.value;
  const sec = Math.max(0, Math.floor((end - p.startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

function statusColor(p: BackgroundProcessInfo): string {
  if (p.status === 'running') return 'var(--vc-success)';
  if (p.status === 'failed') return 'var(--vc-danger)';
  return 'var(--vc-fg-faint)';
}

function statusText(p: BackgroundProcessInfo): string {
  switch (p.status) {
    case 'running':
      return t('bg.running');
    case 'failed':
      return t('bg.failed', { code: String(p.exitCode ?? p.signal ?? '?') });
    case 'killed':
      return t('bg.killed');
    default:
      return t('bg.exited');
  }
}

async function call<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

async function refreshLogs(): Promise<void> {
  if (!logsFor.value) return;
  const res = await call(() => rpc('bg:logs', { id: logsFor.value!, lines: 400 }));
  if (!res) return;
  const el = logEl();
  const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  logText.value = res.text;
  if (atBottom) {
    requestAnimationFrame(() => {
      const target = logEl();
      if (target) target.scrollTop = target.scrollHeight;
    });
  }
}

function toggleLogs(p: BackgroundProcessInfo): void {
  if (logsFor.value === p.id) {
    logsFor.value = null;
    return;
  }
  logsFor.value = p.id;
  logText.value = '';
  void refreshLogs();
}

watch(logsFor, (id) => {
  if (logTimer) clearInterval(logTimer);
  logTimer = id ? setInterval(() => void refreshLogs(), 1000) : null;
});

onUnmounted(() => {
  if (logTimer) clearInterval(logTimer);
  if (clockTimer) clearInterval(clockTimer);
});

function kill(p: BackgroundProcessInfo): void {
  void call(() => rpc('bg:kill', { id: p.id }));
}

function restart(p: BackgroundProcessInfo): void {
  void call(() => rpc('bg:restart', { id: p.id }));
}

function remove(p: BackgroundProcessInfo): void {
  if (logsFor.value === p.id) logsFor.value = null;
  void call(() => rpc('bg:remove', { id: p.id }));
}

function openPort(port: number): void {
  void call(() => rpc('bg:openPort', { port }));
}
</script>

<template>
  <div
    v-if="processes.length > 0"
    class="mx-3 mb-1.5 rounded-lg border text-[11.5px] overflow-hidden"
    :style="{
      borderColor: failed.length > 0 ? 'var(--vc-danger)' : 'var(--vc-border-subtle)',
      backgroundColor: 'var(--vc-bg-subtle)',
    }"
    data-testid="background-bar"
  >
    <button
      type="button"
      class="w-full flex items-center gap-1.5 px-2.5 py-1 cursor-pointer text-left"
      @click="expanded = !expanded"
    >
      <Server class="w-3 h-3 shrink-0" :style="{ color: running.length > 0 ? 'var(--vc-success)' : 'var(--vc-fg-muted)' }" />
      <span class="font-medium" :style="{ color: 'var(--vc-fg)' }">
        {{ t('bg.summary', { running: running.length, total: processes.length }) }}
      </span>
      <span v-if="failed.length > 0" class="text-[10.5px]" :style="{ color: 'var(--vc-danger)' }">
        · {{ t('bg.failedCount', { count: failed.length }) }}
      </span>
      <span class="flex items-center gap-1 min-w-0 truncate">
        <span
          v-for="port in allPorts"
          :key="port"
          class="px-1 rounded font-mono text-[10px] cursor-pointer hover:underline"
          :style="{ backgroundColor: 'var(--vc-code-bg)', color: 'var(--vc-link)' }"
          :title="t('bg.openPort', { port })"
          @click.stop="openPort(port)"
        >
          :{{ port }}
        </span>
      </span>
      <component :is="expanded ? ChevronDown : ChevronUp" class="w-3 h-3 ml-auto shrink-0 opacity-60" />
    </button>

    <div v-if="expanded" class="border-t max-h-80 overflow-y-auto" :style="{ borderColor: 'var(--vc-border-subtle)' }">
      <div
        v-for="p in processes"
        :key="p.id"
        class="px-2.5 py-1.5 border-b last:border-b-0 space-y-1"
        :style="{ borderColor: 'var(--vc-border-subtle)' }"
        data-testid="background-item"
      >
        <div class="flex items-center gap-1.5">
          <span
            class="w-2 h-2 rounded-full shrink-0"
            :class="{ 'vc-dot-running': p.status === 'running' }"
            :style="{ backgroundColor: statusColor(p) }"
          />
          <span class="font-mono text-[11px] truncate flex-1" :title="`${p.command}\n${p.cwd}`" :style="{ color: 'var(--vc-fg)' }">
            {{ p.command }}
          </span>
          <span class="text-[10px] shrink-0" :style="{ color: statusColor(p) }">{{ statusText(p) }}</span>
          <span class="text-[10px] font-mono shrink-0" :style="{ color: 'var(--vc-fg-faint)' }">{{ uptime(p) }}</span>
        </div>
        <div class="flex items-center gap-1 flex-wrap">
          <button
            v-for="port in p.ports"
            :key="port"
            type="button"
            class="inline-flex items-center gap-0.5 px-1 rounded font-mono text-[10px] cursor-pointer vc-hover"
            :style="{ color: 'var(--vc-link)' }"
            @click="openPort(port)"
          >
            <ExternalLink class="w-2.5 h-2.5" />
            localhost:{{ port }}
          </button>
          <span class="ml-auto" />
          <button type="button" class="p-1 rounded vc-hover cursor-pointer" :title="t('bg.logs')" @click="toggleLogs(p)">
            <ScrollText class="w-3 h-3" :style="{ color: logsFor === p.id ? 'var(--vc-brand)' : undefined }" />
          </button>
          <button type="button" class="p-1 rounded vc-hover cursor-pointer" :title="t('bg.restart')" @click="restart(p)">
            <RotateCw class="w-3 h-3" />
          </button>
          <button
            v-if="p.status === 'running'"
            type="button"
            class="p-1 rounded vc-hover cursor-pointer"
            :title="t('bg.kill')"
            data-testid="background-kill"
            @click="kill(p)"
          >
            <Square class="w-3 h-3" :style="{ color: 'var(--vc-danger)' }" />
          </button>
          <button
            v-if="p.status === 'failed'"
            type="button"
            class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10.5px] cursor-pointer"
            :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
            :title="t('bg.sendLogsTitle')"
            @click="emit('sendLogs', p)"
          >
            <Send class="w-3 h-3" />
            <span>{{ t('bg.sendLogs') }}</span>
          </button>
          <button
            v-if="p.status !== 'running'"
            type="button"
            class="p-1 rounded vc-hover cursor-pointer"
            :title="t('bg.remove')"
            @click="remove(p)"
          >
            <X class="w-3 h-3" />
          </button>
        </div>
        <pre
          v-if="logsFor === p.id"
          ref="logRef"
          class="max-h-48 overflow-auto p-1.5 rounded font-mono text-[10px] leading-4 whitespace-pre-wrap"
          :style="{ backgroundColor: 'var(--vc-code-bg)', color: 'var(--vc-fg-muted)' }"
        >{{ logText || t('bg.noOutput') }}</pre>
        <pre
          v-else-if="p.status === 'failed' && p.lastLines.length > 0"
          class="max-h-24 overflow-auto p-1.5 rounded font-mono text-[10px] leading-4 whitespace-pre-wrap"
          :style="{ backgroundColor: 'var(--vc-danger-soft)', color: 'var(--vc-danger)' }"
        >{{ p.lastLines.join('\n') }}</pre>
      </div>
    </div>
  </div>
</template>
