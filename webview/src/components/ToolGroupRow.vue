<script setup lang="ts">
import { computed, ref } from 'vue';
import { ChevronDown, ChevronRight } from 'lucide-vue-next';
import { readFilePathOf } from '@shared/readLabel';
import { toolFileLabel, toolFilePaths } from '@shared/toolLabel';
import type { ApprovalDecision, FileChangeRecord, ToolCallState } from '@shared/types';
import { useI18n } from '../i18n';
import ReadToolLabel from './ReadToolLabel.vue';
import ImageReadLabel from './ImageReadLabel.vue';
import ToolCallCard from './ToolCallCard.vue';

const { t } = useI18n();

const props = defineProps<{
  tools: ToolCallState[];
  fileChanges?: FileChangeRecord[];
  nowTick?: number;
}>();

const emit = defineEmits<{
  respondApproval: [requestId: string, decision: ApprovalDecision];
  openDiff: [changeId: string];
}>();

const INITIAL_VISIBLE_LIMIT = 24;
const expanded = ref(false);
const showAllEarlier = ref(false);

const isRunning = computed(() => props.tools.some((tool) => tool.status === 'running'));
const failedCount = computed(
  () => props.tools.filter((tool) => tool.status === 'error' || tool.status === 'denied').length,
);

const activeToolIndex = computed(() => {
  for (let i = props.tools.length - 1; i >= 0; i--) {
    if (props.tools[i].status === 'running') {
      return i;
    }
  }
  return props.tools.length - 1;
});

const activeTool = computed(() => props.tools[activeToolIndex.value]);

function getToolVerb(toolName: string): string {
  switch (toolName) {
    case 'Read':
      return t('tool.verb.read');
    case 'Edit':
    case 'MultiEdit':
      return t('tool.verb.update');
    case 'Write':
      return t('tool.verb.write');
    case 'Bash':
      return t('tool.verb.bash');
    case 'Glob':
      return t('tool.verb.searchFiles');
    case 'Grep':
      return t('tool.verb.search');
    default:
      return toolName;
  }
}

function getToolTarget(tool: ToolCallState): string {
  const input = tool.input || {};
  if (tool.toolName === 'Bash' && typeof input.command === 'string') {
    const cmd = input.command.replace(/\s+/g, ' ').trim();
    return cmd.length > 48 ? `${cmd.slice(0, 48)}…` : cmd;
  }
  if (typeof input.file_path === 'string' || tool.toolName === 'MultiEdit') return toolFileLabel(tool);
  if (typeof input.pattern === 'string') {
    return `"${input.pattern}"`;
  }
  if (typeof input.path === 'string') return toolFileLabel(tool);
  return '';
}

const totalDurationLabel = computed(() => {
  if (props.tools.length === 0) return '';
  let minStart = Infinity;
  let maxEnd = 0;
  for (const tool of props.tools) {
    if (tool.startedAt && tool.startedAt < minStart) {
      minStart = tool.startedAt;
    }
    const end =
      tool.status === 'running'
        ? (props.nowTick ?? Date.now())
        : (tool.endedAt ?? tool.startedAt ?? 0);
    if (end > maxEnd) {
      maxEnd = end;
    }
  }
  if (!Number.isFinite(minStart) || maxEnd <= minStart) return '';
  const ms = maxEnd - minStart;
  if (ms < 200) return '';
  if (ms < 1000) return `${ms}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  return `${mins}m ${remSec}s`;
});

const summaryLabel = computed(() => {
  let readCount = 0;
  let searchCount = 0;
  let editCount = 0;
  let cmdCount = 0;
  let otherCount = 0;

  for (const tool of props.tools) {
    if (tool.toolName === 'Read') {
      readCount += 1;
    } else if (tool.toolName === 'Glob' || tool.toolName === 'Grep') {
      searchCount += 1;
    } else if (tool.toolName === 'Edit' || tool.toolName === 'MultiEdit' || tool.toolName === 'Write') {
      editCount += 1;
    } else if (tool.toolName === 'Bash') {
      cmdCount += 1;
    } else {
      otherCount += 1;
    }
  }

  const isPureExploration = editCount === 0 && cmdCount === 0 && otherCount === 0;

  if (isRunning.value && activeTool.value) {
    const target = getToolTarget(activeTool.value);
    if (isPureExploration) {
      return target
        ? t('toolGroup.exploringTarget', { target, count: props.tools.length })
        : t('toolGroup.exploringGeneric', { count: props.tools.length });
    }
    const verb = getToolVerb(activeTool.value.toolName);
    const step = activeToolIndex.value + 1;
    return target
      ? t('toolGroup.runningStep', { step, verb, target })
      : t('toolGroup.runningStepNoTarget', { step, verb });
  }

  const parts: string[] = [];
  if (readCount > 0) {
    parts.push(
      readCount === 1 ? t('toolGroup.readOne') : t('toolGroup.readMany', { count: readCount }),
    );
  }
  if (searchCount > 0) {
    parts.push(
      searchCount === 1
        ? t('toolGroup.searchOne')
        : t('toolGroup.searchMany', { count: searchCount }),
    );
  }
  if (editCount > 0) {
    parts.push(
      editCount === 1 ? t('toolGroup.editOne') : t('toolGroup.editMany', { count: editCount }),
    );
  }
  if (cmdCount > 0) {
    parts.push(
      cmdCount === 1 ? t('toolGroup.cmdOne') : t('toolGroup.cmdMany', { count: cmdCount }),
    );
  }
  if (otherCount > 0) {
    parts.push(t('toolGroup.otherMany', { count: otherCount }));
  }

  return parts.length > 0
    ? parts.join(t('toolGroup.exploredJoin'))
    : t('toolGroup.exploredFallback', { count: props.tools.length });
});

const dotColor = computed(() => {
  if (isRunning.value) return 'var(--vc-brand)';
  if (failedCount.value > 0) return 'var(--vc-warn)';
  return 'var(--vc-success)';
});

const hiddenEarlierCount = computed(() => {
  if (showAllEarlier.value || props.tools.length <= INITIAL_VISIBLE_LIMIT) {
    return 0;
  }
  return props.tools.length - INITIAL_VISIBLE_LIMIT;
});

const visibleTools = computed(() => {
  if (hiddenEarlierCount.value === 0) {
    return props.tools;
  }
  return props.tools.slice(hiddenEarlierCount.value);
});

// REQ-09: merge multiple reads of the same file into a single `read file:1-50, 180-240` row
type DisplayItem =
  | { kind: 'read'; key: string; tools: ToolCallState[] }
  | { kind: 'images'; key: string; tools: ToolCallState[] }
  | { kind: 'tool'; key: string; tool: ToolCallState };

const displayItems = computed<DisplayItem[]>(() => {
  const items: DisplayItem[] = [];
  const readIndex = new Map<string, number>();
  let imagesIdx = -1;
  for (const tool of visibleTools.value) {
    // REQ-10: all image reads in a trajectory collapse into one horizontal gallery strip
    if (tool.toolName === 'Read' && tool.imageMeta) {
      if (imagesIdx >= 0) {
        const item = items[imagesIdx];
        if (item.kind === 'images') item.tools.push(tool);
      } else {
        imagesIdx = items.length;
        items.push({ kind: 'images', key: tool.toolUseId, tools: [tool] });
      }
      continue;
    }
    const isPlainRead =
      tool.toolName === 'Read' &&
      tool.status !== 'error' &&
      tool.status !== 'denied' &&
      tool.status !== 'awaiting-approval';
    if (isPlainRead) {
      const fp = readFilePathOf(tool);
      const idx = readIndex.get(fp);
      if (idx !== undefined) {
        const item = items[idx];
        if (item.kind === 'read') item.tools.push(tool);
        continue;
      }
      readIndex.set(fp, items.length);
      items.push({ kind: 'read', key: tool.toolUseId, tools: [tool] });
    } else {
      items.push({ kind: 'tool', key: tool.toolUseId, tool });
    }
  }
  return items;
});

function matchFileChange(tool: ToolCallState): FileChangeRecord | undefined {
  if (!props.fileChanges?.length) return undefined;
  const rawPath =
    typeof tool.input?.file_path === 'string'
      ? tool.input.file_path
      : typeof tool.input?.path === 'string'
        ? tool.input.path
        : '';
  if (!rawPath) return undefined;
  const norm = rawPath.replace(/\\/g, '/');
  return props.fileChanges.find((c) => {
    const rel = c.relativePath.replace(/\\/g, '/');
    const abs = c.filePath.replace(/\\/g, '/');
    return abs === norm || rel === norm || norm.endsWith(`/${rel}`) || abs.endsWith(`/${norm}`);
  });
}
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
          backgroundColor: dotColor,
          opacity: isRunning ? 1 : 0.85,
        }"
      />

      <span
        class="text-[12px] font-medium truncate flex-1 min-w-0"
        :class="{ 'vc-shimmer': isRunning }"
        :style="{ color: isRunning ? 'var(--vc-fg)' : 'var(--vc-fg-muted)' }"
        :title="isRunning && activeTool ? toolFilePaths(activeTool).join('\n') || summaryLabel : summaryLabel"
      >
        {{ summaryLabel }}
      </span>

      <div class="flex items-center gap-1.5 shrink-0">
        <!-- Cumulative Step Count Badge -->
        <span
          class="px-1.5 py-0.2 rounded text-[10px] font-mono"
          :style="{
            backgroundColor: 'var(--vc-bg-subtle)',
            color: 'var(--vc-fg-muted)',
          }"
        >
          {{ t('toolGroup.stepsBadge', { count: tools.length }) }}
        </span>

        <!-- Optional Failed Badge -->
        <span
          v-if="failedCount > 0"
          class="px-1.5 py-0.2 rounded text-[10px] font-mono"
          :style="{
            backgroundColor: 'var(--vc-danger-soft)',
            color: 'var(--vc-danger)',
          }"
        >
          {{ t('toolGroup.failedBadge', { count: failedCount }) }}
        </span>

        <!-- Live / Total Elapsed Duration -->
        <span
          v-if="totalDurationLabel"
          class="text-[10px] font-mono"
          :style="{ color: 'var(--vc-fg-faint)' }"
        >
          {{ totalDurationLabel }}
        </span>

        <component
          :is="expanded ? ChevronDown : ChevronRight"
          class="w-3.5 h-3.5 shrink-0 opacity-45 group-hover:opacity-90"
        />
      </div>
    </button>

    <div
      v-if="expanded"
      class="ml-[9px] pl-2.5 mt-0.5 mb-1 border-l space-y-0.5"
      :style="{ borderColor: 'var(--vc-border)' }"
    >
      <button
        v-if="hiddenEarlierCount > 0"
        type="button"
        class="w-full text-left px-1.5 py-1 rounded text-[11px] vc-hover cursor-pointer"
        :style="{ color: 'var(--vc-link)' }"
        @click="showAllEarlier = true"
      >
        {{ t('toolGroup.showEarlier', { count: hiddenEarlierCount }) }}
      </button>

      <template v-for="item in displayItems" :key="item.key">
        <ReadToolLabel v-if="item.kind === 'read'" :tools="item.tools" />
        <ImageReadLabel v-else-if="item.kind === 'images'" :tools="item.tools" />
        <ToolCallCard
          v-else
          :tool="item.tool"
          :file-change="matchFileChange(item.tool)"
          :compact="true"
          @respond-approval="(reqId, dec) => emit('respondApproval', reqId, dec)"
          @open-diff="(changeId) => emit('openDiff', changeId)"
        />
      </template>
    </div>
  </div>
</template>
