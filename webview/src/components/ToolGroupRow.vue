<script setup lang="ts">
import { computed, ref } from 'vue';
import { ChevronDown, ChevronRight } from 'lucide-vue-next';
import type { ApprovalDecision, ToolCallState } from '@shared/types';
import ToolCallCard from './ToolCallCard.vue';

const props = defineProps<{
  tools: ToolCallState[];
}>();

const emit = defineEmits<{
  respondApproval: [requestId: string, decision: ApprovalDecision];
  openDiff: [changeId: string];
}>();

const expanded = ref(false);

const isRunning = computed(() => props.tools.some((t) => t.status === 'running'));
const activeTool = computed(
  () => props.tools.find((t) => t.status === 'running') ?? props.tools[props.tools.length - 1],
);

const summaryLabel = computed(() => {
  let readCount = 0;
  let searchCount = 0;
  for (const t of props.tools) {
    if (t.toolName === 'Read') {
      readCount += 1;
    } else {
      searchCount += 1;
    }
  }

  if (isRunning.value && activeTool.value) {
    const input = activeTool.value.input || {};
    const target =
      typeof input.file_path === 'string'
        ? input.file_path.replace(/\\/g, '/').split('/').pop()
        : typeof input.pattern === 'string'
          ? `"${input.pattern}"`
          : '';
    return target
      ? `正在探索 ${target} (${props.tools.length})`
      : `正在探索代码库 (${props.tools.length})`;
  }

  const parts: string[] = [];
  if (readCount > 0) parts.push(`阅读 ${readCount} 个文件`);
  if (searchCount > 0) parts.push(`${searchCount} 次搜索`);
  return parts.length > 0 ? `已${parts.join('，')}` : `已执行 ${props.tools.length} 项探索`;
});
</script>

<template>
  <div class="text-xs">
    <button
      type="button"
      class="w-full group flex items-center gap-2 rounded-md px-1.5 py-1 text-left vc-hover cursor-pointer select-none"
      @click="expanded = !expanded"
    >
      <span
        class="w-[7px] h-[7px] rounded-full shrink-0"
        :class="{ 'vc-dot-running': isRunning }"
        :style="{
          backgroundColor: isRunning ? 'var(--vc-brand)' : 'var(--vc-success)',
          opacity: isRunning ? 1 : 0.75,
        }"
      />
      <span
        class="text-[12px] font-medium truncate flex-1"
        :class="{ 'vc-shimmer': isRunning }"
        :style="{ color: isRunning ? 'var(--vc-fg)' : 'var(--vc-fg-muted)' }"
      >
        {{ summaryLabel }}
      </span>
      <component
        :is="expanded ? ChevronDown : ChevronRight"
        class="w-3.5 h-3.5 shrink-0 opacity-45 group-hover:opacity-90"
      />
    </button>

    <div
      v-if="expanded"
      class="ml-[9px] pl-2.5 mt-0.5 mb-1 border-l space-y-0.5"
      :style="{ borderColor: 'var(--vc-border)' }"
    >
      <ToolCallCard
        v-for="tool in tools"
        :key="tool.toolUseId"
        :tool="tool"
        :compact="true"
        @respond-approval="(reqId, dec) => emit('respondApproval', reqId, dec)"
        @open-diff="(changeId) => emit('openDiff', changeId)"
      />
    </div>
  </div>
</template>
