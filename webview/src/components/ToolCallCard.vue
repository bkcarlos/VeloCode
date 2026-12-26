<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  MonitorUp,
  ShieldAlert,
} from 'lucide-vue-next';
import type { ApprovalDecision, FileChangeRecord, ToolCallState } from '@shared/types';
import { useI18n } from '../i18n';
import ReadToolLabel from './ReadToolLabel.vue';
import ImageReadLabel from './ImageReadLabel.vue';

const { t } = useI18n();

const props = defineProps<{
  tool: ToolCallState;
  fileChange?: FileChangeRecord;
  compact?: boolean;
}>();

const emit = defineEmits<{
  respondApproval: [requestId: string, decision: ApprovalDecision];
  openDiff: [changeId: string];
}>();

const expanded = ref(false);
const showRawJson = ref(false);

// REQ-09: successful/running Read calls render as the compact `read file:range` label with hover preview
const isPlainRead = computed(
  () =>
    props.tool.toolName === 'Read' &&
    !props.tool.imageMeta &&
    (props.tool.status === 'completed' || props.tool.status === 'running'),
);
// REQ-10: image reads render with thumbnail, resolution and Vision status
const isImageRead = computed(() => props.tool.toolName === 'Read' && Boolean(props.tool.imageMeta));

// REQ-04: "Move to background" for long-running foreground Bash commands
const foregroundCommands = inject<Set<string>>('vcForegroundCommands', new Set());
const moveToBackground = inject<(toolUseId: string) => Promise<void>>('vcMoveToBackground', async () => {});
const canMoveToBackground = computed(
  () => props.tool.toolName === 'Bash' && props.tool.status === 'running' && foregroundCommands.has(props.tool.toolUseId),
);
const isBackgroundResult = computed(
  () => props.tool.toolName === 'Bash' && /^(Started background process|Moved to background)/.test(props.tool.resultPreview ?? ''),
);

function basename(p: string): string {
  const clean = p.replace(/\\/g, '/');
  const parts = clean.split('/');
  return parts[parts.length - 1] || clean;
}

function dirname(p: string): string {
  const clean = p.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx > 0 ? clean.slice(0, idx) : '';
}

const filePathStr = computed(() => {
  const input = props.tool.input || {};
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.path === 'string') return input.path;
  return '';
});

const toolVerb = computed(() => {
  switch (props.tool.toolName) {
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
    case 'WebSearch':
      return t('tool.verb.webSearch');
    case 'WebFetch':
      return t('tool.verb.webFetch');
    case 'SubAgent':
      return t('tool.verb.subAgent');
    default: {
      // MCP tools: mcp__server__tool -> "server · tool"
      const m = props.tool.toolName.match(/^mcp__(.+?)__(.+)$/);
      return m ? `${m[1]} · ${m[2]}` : props.tool.toolName;
    }
  }
});

const primaryTarget = computed(() => {
  const input = props.tool.input || {};
  if (props.tool.toolName === 'Bash' && typeof input.command === 'string') {
    return input.command.replace(/\s+/g, ' ').trim();
  }
  if (props.tool.toolName === 'Grep' && typeof input.pattern === 'string') {
    return `"${input.pattern}"`;
  }
  if (props.tool.toolName === 'Glob' && typeof input.pattern === 'string') {
    return input.pattern;
  }
  if (props.tool.toolName === 'SubAgent') {
    if (Array.isArray(input.tasks) && input.tasks.length > 0) {
      return `${input.tasks.length} parallel tasks`;
    }
    if (typeof input.title === 'string' && input.title.trim()) {
      return input.title;
    }
    if (typeof input.goal === 'string') {
      return input.goal.slice(0, 64);
    }
  }
  if (props.tool.toolName === 'WebSearch' && typeof input.query === 'string') {
    return `"${input.query}"`;
  }
  if (props.tool.toolName === 'WebFetch' && typeof input.url === 'string') {
    return input.url;
  }
  if (props.tool.toolName === 'MultiEdit' && Array.isArray(input.files)) {
    const names = input.files
      .map((f) => (f && typeof f === 'object' && typeof (f as { file_path?: unknown }).file_path === 'string'
        ? basename((f as { file_path: string }).file_path)
        : ''))
      .filter(Boolean);
    if (names.length > 0) return names.join(', ');
  }
  if (filePathStr.value) {
    return basename(filePathStr.value);
  }
  const keys = Object.keys(input);
  return keys.length > 0 ? JSON.stringify(input).slice(0, 72) : '';
});

const secondaryTarget = computed(() => {
  const input = props.tool.input || {};
  if (props.tool.toolName === 'Read') {
    const dir = dirname(filePathStr.value);
    const offset = typeof input.offset === 'number' ? input.offset : undefined;
    const limit = typeof input.limit === 'number' ? input.limit : undefined;
    const range =
      offset && limit
        ? `L${offset}-${offset + limit - 1}`
        : offset
          ? `L${offset}+`
          : '';
    return [dir, range].filter(Boolean).join(' · ');
  }
  if (['Edit', 'MultiEdit', 'Write'].includes(props.tool.toolName)) {
    return dirname(filePathStr.value);
  }
  if ((props.tool.toolName === 'Grep' || props.tool.toolName === 'Glob') && typeof input.path === 'string') {
    return t('tool.inDir', { dir: input.path });
  }
  return '';
});

interface DiffLine {
  kind: 'ctx' | 'del' | 'add';
  text: string;
}

const editDiffInfo = computed<{ added: number; removed: number; lines: DiffLine[] } | null>(() => {
  const input = props.tool.input || {};
  if (props.tool.toolName === 'Edit') {
    const oldStr = typeof input.old_string === 'string' ? input.old_string : '';
    const newStr = typeof input.new_string === 'string' ? input.new_string : '';
    if (!oldStr && !newStr) return null;
    const oldLines = oldStr ? oldStr.split(/\r?\n/) : [];
    const newLines = newStr ? newStr.split(/\r?\n/) : [];

    // Trim unchanged common prefix/suffix lines so diff counts and preview stay accurate
    let prefix = 0;
    while (
      prefix < oldLines.length &&
      prefix < newLines.length &&
      oldLines[prefix] === newLines[prefix]
    ) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }

    const delLines = oldLines.slice(prefix, oldLines.length - suffix);
    const addLines = newLines.slice(prefix, newLines.length - suffix);
    const ctxBefore = oldLines.slice(Math.max(0, prefix - 2), prefix);
    const ctxAfter = oldLines.slice(oldLines.length - suffix, oldLines.length - suffix + 2);

    const lines: DiffLine[] = [
      ...ctxBefore.map((text) => ({ kind: 'ctx' as const, text })),
      ...delLines.map((text) => ({ kind: 'del' as const, text })),
      ...addLines.map((text) => ({ kind: 'add' as const, text })),
      ...ctxAfter.map((text) => ({ kind: 'ctx' as const, text })),
    ];
    return {
      added: addLines.length,
      removed: delLines.length,
      lines: lines.slice(0, 80),
    };
  }
  if (props.tool.toolName === 'Write' && typeof input.content === 'string') {
    const newLines = input.content.split(/\r?\n/);
    return {
      added: newLines.length,
      removed: 0,
      lines: newLines.slice(0, 60).map((text) => ({ kind: 'add' as const, text })),
    };
  }
  return null;
});

const diffStats = computed(() => {
  if (props.fileChange) {
    return {
      added: props.fileChange.addedLines,
      removed: props.fileChange.removedLines,
    };
  }
  if (editDiffInfo.value) {
    return {
      added: editDiffInfo.value.added,
      removed: editDiffInfo.value.removed,
    };
  }
  return null;
});

const durationLabel = computed(() => {
  if (!props.tool.endedAt || !props.tool.startedAt) return '';
  const ms = props.tool.endedAt - props.tool.startedAt;
  if (ms < 300) return '';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
});

const dotColor = computed(() => {
  switch (props.tool.status) {
    case 'running':
      return 'var(--vc-brand)';
    case 'awaiting-approval':
      return 'var(--vc-warn)';
    case 'completed':
      return 'var(--vc-success)';
    case 'denied':
    case 'error':
      return 'var(--vc-danger)';
    default:
      return 'var(--vc-fg-muted)';
  }
});

const formattedInput = computed(() => {
  try {
    return JSON.stringify(props.tool.input, null, 2);
  } catch {
    return String(props.tool.input);
  }
});

function onDecision(decision: ApprovalDecision): void {
  if (!props.tool.approval) return;
  emit('respondApproval', props.tool.approval.requestId, decision);
}
</script>

<template>
  <ImageReadLabel v-if="isImageRead" :tools="[tool]" />
  <ReadToolLabel v-else-if="isPlainRead" :tools="[tool]" />
  <div v-else class="text-xs">
    <!-- Claude Code Style Compact Tool Timeline Row -->
    <div
      class="group flex items-center gap-1.5 rounded-md px-1.5 py-1 vc-hover select-none"
      :class="compact ? 'py-0.5' : 'py-1'"
    >
      <button
        type="button"
        class="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
        @click="expanded = !expanded"
      >
        <!-- Status Dot -->
        <span
          class="w-[7px] h-[7px] rounded-full shrink-0"
          :class="{ 'vc-dot-running': tool.status === 'running' || tool.status === 'awaiting-approval' }"
          :style="{
            backgroundColor: dotColor,
            opacity: tool.status === 'completed' ? 0.85 : 1,
          }"
        />

        <!-- Verb + Target -->
        <span class="font-semibold shrink-0 text-[12px]" :style="{ color: 'var(--vc-fg)' }">
          {{ toolVerb }}
        </span>

        <span
          v-if="primaryTarget"
          class="font-mono text-[11.5px] truncate"
          :style="{ color: 'var(--vc-fg-muted)' }"
          :title="filePathStr || primaryTarget"
        >
          {{ primaryTarget }}
        </span>

        <span
          v-if="secondaryTarget"
          class="text-[11px] truncate hidden sm:inline"
          :style="{ color: 'var(--vc-fg-faint)' }"
        >
          {{ secondaryTarget }}
        </span>

        <!-- Inline Diff Counters (+N -M) -->
        <span
          v-if="diffStats && (diffStats.added > 0 || diffStats.removed > 0)"
          class="inline-flex items-center gap-1 font-mono text-[11px] shrink-0"
        >
          <span v-if="diffStats.added > 0" :style="{ color: 'var(--vc-diff-add-fg)' }">
            +{{ diffStats.added }}
          </span>
          <span v-if="diffStats.removed > 0" :style="{ color: 'var(--vc-diff-del-fg)' }">
            -{{ diffStats.removed }}
          </span>
        </span>

        <!-- Status Badge for Denied/Error -->
        <span
          v-if="tool.status === 'denied'"
          class="px-1.5 py-0.2 rounded text-[10px] shrink-0"
          :style="{ backgroundColor: 'var(--vc-danger-soft)', color: 'var(--vc-danger)' }"
        >
          {{ t('tool.status.denied') }}
        </span>
        <span
          v-else-if="tool.status === 'error'"
          class="px-1.5 py-0.2 rounded text-[10px] shrink-0"
          :style="{ backgroundColor: 'var(--vc-danger-soft)', color: 'var(--vc-danger)' }"
        >
          {{ t('tool.status.failed') }}
        </span>
      </button>

      <!-- Right Side Controls -->
      <div class="flex items-center gap-1 shrink-0">
        <span
          v-if="durationLabel"
          class="text-[10px] font-mono"
          :style="{ color: 'var(--vc-fg-faint)' }"
        >
          {{ durationLabel }}
        </span>

        <span
          v-if="isBackgroundResult"
          class="px-1.5 rounded text-[10px]"
          :style="{ backgroundColor: 'var(--vc-brand-soft)', color: 'var(--vc-brand)' }"
        >
          {{ t('bg.badge') }}
        </span>

        <button
          v-if="canMoveToBackground"
          type="button"
          class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] vc-hover cursor-pointer"
          :style="{ color: 'var(--vc-link)' }"
          :title="t('bg.moveToBackgroundTitle')"
          data-testid="move-to-background"
          @click.stop="moveToBackground(tool.toolUseId)"
        >
          <MonitorUp class="w-3 h-3" />
          <span>{{ t('bg.moveToBackground') }}</span>
        </button>

        <button
          v-if="fileChange && !fileChange.reverted"
          type="button"
          class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] vc-hover cursor-pointer opacity-75 hover:opacity-100"
          :style="{ color: 'var(--vc-link)' }"
          :title="t('tool.openDiffTitle')"
          @click.stop="emit('openDiff', fileChange.id)"
        >
          <ExternalLink class="w-3 h-3" />
          <span>{{ t('tool.openDiff') }}</span>
        </button>

        <button
          type="button"
          class="p-0.5 rounded cursor-pointer opacity-45 group-hover:opacity-90"
          :title="expanded ? t('tool.collapseDetails') : t('tool.expandDetails')"
          @click="expanded = !expanded"
        >
          <component :is="expanded ? ChevronDown : ChevronRight" class="w-3.5 h-3.5" />
        </button>
      </div>
    </div>

    <!-- Claude Code Style Inline Permission Confirmation Card -->
    <div
      v-if="tool.status === 'awaiting-approval' && tool.approval"
      class="ml-3 mt-1.5 mb-2 rounded-lg border overflow-hidden"
      :style="{
        borderColor: 'var(--vc-brand-border)',
        backgroundColor: 'var(--vc-bg-elevated)',
      }"
    >
      <div
        class="flex items-start gap-2 px-3 py-2 border-b"
        :style="{
          borderColor: 'var(--vc-border-subtle)',
          backgroundColor: 'var(--vc-brand-soft)',
        }"
      >
        <ShieldAlert class="w-4 h-4 shrink-0 mt-0.5" :style="{ color: 'var(--vc-brand)' }" />
        <div class="min-w-0 flex-1">
          <div class="font-semibold text-[12px]" :style="{ color: 'var(--vc-fg)' }">
            {{ t('tool.approval.title', { tool: tool.toolName }) }}
          </div>
          <div class="text-[11px] mt-0.5" :style="{ color: 'var(--vc-fg-muted)' }">
            {{ tool.approval.reason }}
          </div>
        </div>
      </div>

      <!-- Command or Inline Diff Preview -->
      <div class="px-3 py-2 space-y-2">
        <div
          v-if="tool.toolName === 'Bash' && typeof tool.input.command === 'string'"
          class="rounded-md px-2.5 py-1.5 font-mono text-[11px] overflow-x-auto max-h-28"
          :style="{ backgroundColor: 'var(--vc-code-bg)' }"
        >
          <span :style="{ color: 'var(--vc-fg-faint)' }">$ </span>
          <span>{{ tool.input.command }}</span>
        </div>

        <div
          v-else-if="editDiffInfo && editDiffInfo.lines.length > 0"
          class="rounded-md border overflow-hidden font-mono text-[11px] max-h-40 overflow-y-auto"
          :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-code-bg)' }"
        >
          <div
            v-for="(line, idx) in editDiffInfo.lines"
            :key="idx"
            class="px-2 py-0.5 whitespace-pre overflow-x-auto leading-4"
            :style="{
              backgroundColor:
                line.kind === 'add'
                  ? 'var(--vc-diff-add-bg)'
                  : line.kind === 'del'
                    ? 'var(--vc-diff-del-bg)'
                    : 'transparent',
              color:
                line.kind === 'add'
                  ? 'var(--vc-diff-add-fg)'
                  : line.kind === 'del'
                    ? 'var(--vc-diff-del-fg)'
                    : 'var(--vc-fg-faint)',
            }"
          >{{ line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ' }} {{ line.text }}</div>
        </div>

        <div
          v-else-if="primaryTarget"
          class="rounded-md px-2.5 py-1.5 font-mono text-[11px] overflow-x-auto"
          :style="{ backgroundColor: 'var(--vc-code-bg)' }"
        >
          {{ filePathStr || primaryTarget }}
        </div>

        <!-- Claude Code Numbered Permission Choices -->
        <div class="flex flex-col gap-1 pt-0.5">
          <button
            type="button"
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-[12px] font-medium cursor-pointer transition-opacity hover:opacity-90"
            :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
            @click="onDecision('allow')"
          >
            <span class="font-mono text-[10px] opacity-80 w-3.5">1</span>
            <span>{{ t('tool.approval.allowOnce') }}</span>
          </button>
          <button
            type="button"
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md border text-left text-[12px] vc-hover cursor-pointer"
            :style="{ borderColor: 'var(--vc-border)', color: 'var(--vc-fg)' }"
            @click="onDecision('allow-session')"
          >
            <span class="font-mono text-[10px] opacity-60 w-3.5">2</span>
            <span>{{ t('tool.approval.allowSession') }}</span>
          </button>
          <button
            v-if="tool.approval.suggestedPrefix"
            type="button"
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md border text-left text-[12px] vc-hover cursor-pointer"
            :style="{ borderColor: 'var(--vc-border)', color: 'var(--vc-fg)' }"
            @click="onDecision('allow-always')"
          >
            <span class="font-mono text-[10px] opacity-60 w-3.5">3</span>
            <span class="truncate">{{ t('tool.approval.allowAlways', { prefix: tool.approval.suggestedPrefix }) }}</span>
          </button>
          <button
            type="button"
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md border text-left text-[12px] vc-hover cursor-pointer"
            :style="{ borderColor: 'var(--vc-border-subtle)', color: 'var(--vc-danger)' }"
            @click="onDecision('deny')"
          >
            <span class="font-mono text-[10px] opacity-70 w-3.5">{{ tool.approval.suggestedPrefix ? 4 : 3 }}</span>
            <span>{{ t('tool.approval.deny') }}</span>
          </button>
        </div>
      </div>
    </div>

    <!-- Collapsible Tree-Indented Output / Inline Diff Details -->
    <div
      v-if="expanded"
      class="ml-[9px] pl-3 mt-0.5 mb-1.5 border-l space-y-2 text-[11px]"
      :style="{ borderColor: 'var(--vc-border)' }"
    >
      <!-- Bash Command Block -->
      <div v-if="tool.toolName === 'Bash' && typeof tool.input.command === 'string'">
        <div
          class="rounded-md px-2.5 py-1.5 font-mono overflow-x-auto"
          :style="{ backgroundColor: 'var(--vc-code-bg)' }"
        >
          <span :style="{ color: 'var(--vc-fg-faint)' }">$ </span>
          <span>{{ tool.input.command }}</span>
        </div>
      </div>

      <!-- Inline Diff Preview for Edit / Write -->
      <div v-else-if="editDiffInfo && editDiffInfo.lines.length > 0">
        <div
          class="flex items-center justify-between px-2 py-1 text-[10.5px] font-mono rounded-t-md border border-b-0"
          :style="{
            borderColor: 'var(--vc-border-subtle)',
            backgroundColor: 'var(--vc-bg-subtle)',
            color: 'var(--vc-fg-muted)',
          }"
        >
          <span class="truncate">{{ filePathStr }}</span>
          <span class="shrink-0 ml-2">
            <span v-if="editDiffInfo.added > 0" :style="{ color: 'var(--vc-diff-add-fg)' }">
              +{{ editDiffInfo.added }}
            </span>
            <span
              v-if="editDiffInfo.removed > 0"
              class="ml-1"
              :style="{ color: 'var(--vc-diff-del-fg)' }"
            >
              -{{ editDiffInfo.removed }}
            </span>
          </span>
        </div>
        <div
          class="rounded-b-md border overflow-hidden font-mono text-[11px] max-h-56 overflow-y-auto"
          :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-code-bg)' }"
        >
          <div
            v-for="(line, idx) in editDiffInfo.lines"
            :key="idx"
            class="px-2 py-0.5 whitespace-pre overflow-x-auto leading-4"
            :style="{
              backgroundColor:
                line.kind === 'add'
                  ? 'var(--vc-diff-add-bg)'
                  : line.kind === 'del'
                    ? 'var(--vc-diff-del-bg)'
                    : 'transparent',
              color:
                line.kind === 'add'
                  ? 'var(--vc-diff-add-fg)'
                  : line.kind === 'del'
                    ? 'var(--vc-diff-del-fg)'
                    : 'var(--vc-fg-faint)',
            }"
          >{{ line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ' }} {{ line.text }}</div>
        </div>
      </div>

      <!-- Tool Result / Error Output -->
      <div v-if="tool.resultPreview">
        <pre
          v-path-links
          class="p-2 rounded-md font-mono overflow-x-auto max-h-48 whitespace-pre-wrap leading-4"
          :style="{
            backgroundColor: tool.isError ? 'var(--vc-danger-soft)' : 'var(--vc-code-bg)',
            color: tool.isError ? 'var(--vc-danger)' : 'var(--vc-fg-muted)',
          }"
        >{{ tool.resultPreview }}</pre>
      </div>

      <!-- Optional Raw Arguments Toggle -->
      <div>
        <button
          type="button"
          class="text-[10px] cursor-pointer hover:underline"
          :style="{ color: 'var(--vc-fg-faint)' }"
          @click="showRawJson = !showRawJson"
        >
          {{ showRawJson ? t('tool.hideRawArgs') : t('tool.showRawArgs') }}
        </button>
        <pre
          v-if="showRawJson"
          class="mt-1 p-2 rounded-md font-mono overflow-x-auto max-h-36 text-[10.5px]"
          :style="{ backgroundColor: 'var(--vc-code-bg)', color: 'var(--vc-fg-muted)' }"
        >{{ formattedInput }}</pre>
      </div>
    </div>
  </div>
</template>
