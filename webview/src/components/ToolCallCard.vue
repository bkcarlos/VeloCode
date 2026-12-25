<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Loader2,
  ShieldAlert,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-vue-next';
import type { ApprovalDecision, ToolCallState } from '@shared/types';

const props = defineProps<{
  tool: ToolCallState;
}>();

const emit = defineEmits<{
  respondApproval: [requestId: string, decision: ApprovalDecision];
}>();

const expanded = ref(false);

const summaryText = computed(() => {
  const input = props.tool.input || {};
  if (typeof input.command === 'string') {
    return input.command;
  }
  if (typeof input.file_path === 'string') {
    return input.file_path;
  }
  if (typeof input.path === 'string') {
    return input.path;
  }
  if (typeof input.pattern === 'string') {
    return input.pattern;
  }
  const keys = Object.keys(input);
  return keys.length > 0 ? JSON.stringify(input).slice(0, 80) : '';
});

const formattedInput = computed(() => {
  try {
    return JSON.stringify(props.tool.input, null, 2);
  } catch {
    return String(props.tool.input);
  }
});

const isShell = computed(() => props.tool.toolName === 'Bash');
const isFileTool = computed(() =>
  ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(props.tool.toolName),
);

function onDecision(decision: ApprovalDecision): void {
  if (!props.tool.approval) {
    return;
  }
  emit('respondApproval', props.tool.approval.requestId, decision);
}
</script>

<template>
  <div
    class="rounded-md border text-xs overflow-hidden transition-colors"
    :style="{
      borderColor:
        tool.status === 'awaiting-approval'
          ? 'var(--vc-warn)'
          : tool.status === 'denied' || tool.status === 'error'
            ? 'var(--vc-danger)'
            : 'var(--vc-border)',
      backgroundColor: 'var(--vc-bg-elevated)',
    }"
  >
    <button
      type="button"
      class="w-full flex items-center gap-1.5 px-2.5 py-1.5 text-left hover:bg-white/5 cursor-pointer"
      @click="expanded = !expanded"
    >
      <component :is="expanded ? ChevronDown : ChevronRight" class="w-3.5 h-3.5 shrink-0 opacity-70" />
      <component
        :is="isShell ? Terminal : isFileTool ? FileCode2 : Wrench"
        class="w-3.5 h-3.5 shrink-0 opacity-80"
      />
      <span class="font-medium shrink-0">{{ tool.toolName }}</span>
      <span class="truncate opacity-70 font-mono text-[11px] flex-1">{{ summaryText }}</span>

      <Loader2
        v-if="tool.status === 'running'"
        class="w-3.5 h-3.5 shrink-0 animate-spin opacity-80"
      />
      <ShieldAlert
        v-else-if="tool.status === 'awaiting-approval'"
        class="w-3.5 h-3.5 shrink-0"
        :style="{ color: 'var(--vc-warn)' }"
      />
      <CheckCircle2
        v-else-if="tool.status === 'completed'"
        class="w-3.5 h-3.5 shrink-0"
        :style="{ color: 'var(--vc-success)' }"
      />
      <XCircle
        v-else
        class="w-3.5 h-3.5 shrink-0"
        :style="{ color: 'var(--vc-danger)' }"
      />
    </button>

    <!-- Inline High-Risk Approval Card (Zero Blocking Modal) -->
    <div
      v-if="tool.status === 'awaiting-approval' && tool.approval"
      class="px-2.5 py-2 border-t space-y-2"
      :style="{
        borderColor: 'var(--vc-border)',
        backgroundColor: 'rgba(251, 191, 36, 0.08)',
      }"
    >
      <div class="flex items-start gap-1.5">
        <ShieldAlert class="w-4 h-4 shrink-0 mt-0.5" :style="{ color: 'var(--vc-warn)' }" />
        <div class="min-w-0 flex-1">
          <div class="font-medium text-[12px]">高危操作确认</div>
          <div class="opacity-85 text-[11px] mt-0.5">{{ tool.approval.reason }}</div>
        </div>
      </div>

      <pre
        v-if="summaryText"
        class="p-1.5 rounded text-[11px] font-mono overflow-x-auto max-h-24"
        :style="{ backgroundColor: 'var(--vc-code-bg)' }"
      >{{ summaryText }}</pre>

      <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
        <button
          type="button"
          class="px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer"
          :style="{ backgroundColor: 'var(--vc-accent)', color: 'var(--vc-accent-fg)' }"
          @click="onDecision('allow')"
        >
          允许一次
        </button>
        <button
          type="button"
          class="px-2.5 py-1 rounded text-[11px] border cursor-pointer hover:bg-white/10"
          :style="{ borderColor: 'var(--vc-border)' }"
          @click="onDecision('allow-session')"
        >
          本会话放行同类
        </button>
        <button
          type="button"
          class="px-2.5 py-1 rounded text-[11px] border cursor-pointer hover:bg-red-500/15"
          :style="{ borderColor: 'var(--vc-danger)', color: 'var(--vc-danger)' }"
          @click="onDecision('deny')"
        >
          拒绝
        </button>
      </div>
    </div>

    <!-- Collapsible Input & Result Details -->
    <div
      v-if="expanded"
      class="px-2.5 py-2 border-t space-y-1.5 text-[11px]"
      :style="{ borderColor: 'var(--vc-border)' }"
    >
      <div>
        <div class="opacity-60 mb-0.5">Input</div>
        <pre
          class="p-1.5 rounded font-mono overflow-x-auto max-h-36"
          :style="{ backgroundColor: 'var(--vc-code-bg)' }"
        >{{ formattedInput }}</pre>
      </div>
      <div v-if="tool.resultPreview">
        <div class="opacity-60 mb-0.5">{{ tool.isError ? 'Error / Policy' : 'Output' }}</div>
        <pre
          class="p-1.5 rounded font-mono overflow-x-auto max-h-40 whitespace-pre-wrap"
          :style="{
            backgroundColor: 'var(--vc-code-bg)',
            color: tool.isError ? 'var(--vc-danger)' : 'inherit',
          }"
        >{{ tool.resultPreview }}</pre>
      </div>
    </div>
  </div>
</template>
