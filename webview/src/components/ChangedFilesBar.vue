<script setup lang="ts">
import { computed } from 'vue';
import { FileDiff, RotateCcw, Undo2 } from 'lucide-vue-next';
import type { FileChangeRecord } from '@shared/types';

const props = defineProps<{
  changes: FileChangeRecord[];
  checkpointUuid?: string;
}>();

const emit = defineEmits<{
  openDiff: [changeId: string];
  revertFile: [changeId: string];
  rewindTurn: [turnId: string, checkpointUuid?: string];
}>();

const turnId = computed(() => props.changes[0]?.turnId ?? '');
const hasActiveChanges = computed(() => props.changes.some((c) => !c.reverted));
</script>

<template>
  <div
    v-if="changes.length > 0"
    class="rounded-md border text-xs overflow-hidden"
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
  >
    <div
      class="flex items-center justify-between px-2.5 py-1.5 border-b"
      :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'rgba(128,128,128,0.06)' }"
    >
      <div class="flex items-center gap-1.5 font-medium">
        <FileDiff class="w-3.5 h-3.5 opacity-80" />
        <span>已变更 {{ changes.length }} 个文件</span>
      </div>
      <button
        v-if="hasActiveChanges && turnId"
        type="button"
        class="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] border hover:bg-white/10 cursor-pointer"
        :style="{ borderColor: 'var(--vc-border)' }"
        title="将本轮所有文件改动回滚到执行前状态"
        @click="emit('rewindTurn', turnId, checkpointUuid)"
      >
        <RotateCcw class="w-3 h-3" />
        <span>回滚本轮</span>
      </button>
    </div>

    <div class="divide-y" :style="{ borderColor: 'var(--vc-border)' }">
      <div
        v-for="change in changes"
        :key="change.id"
        class="flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-white/5"
        :class="{ 'opacity-50 line-through': change.reverted }"
      >
        <button
          type="button"
          class="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
          title="在编辑器中打开原生 Diff 对比"
          @click="emit('openDiff', change.id)"
        >
          <span
            class="px-1 rounded text-[10px] font-mono uppercase shrink-0"
            :style="{
              backgroundColor:
                change.status === 'created'
                  ? 'rgba(74, 222, 128, 0.16)'
                  : change.status === 'deleted'
                    ? 'rgba(248, 113, 113, 0.16)'
                    : 'rgba(96, 165, 250, 0.16)',
              color:
                change.status === 'created'
                  ? 'var(--vc-success)'
                  : change.status === 'deleted'
                    ? 'var(--vc-danger)'
                    : '#60a5fa',
            }"
          >
            {{ change.status === 'created' ? 'A' : change.status === 'deleted' ? 'D' : 'M' }}
          </span>
          <span class="truncate font-mono text-[11px]">{{ change.relativePath }}</span>
        </button>

        <div class="flex items-center gap-2 shrink-0">
          <span class="font-mono text-[11px]">
            <span v-if="change.addedLines > 0" :style="{ color: 'var(--vc-success)' }">
              +{{ change.addedLines }}
            </span>
            <span
              v-if="change.removedLines > 0"
              class="ml-1"
              :style="{ color: 'var(--vc-danger)' }"
            >
              -{{ change.removedLines }}
            </span>
          </span>
          <button
            v-if="!change.reverted"
            type="button"
            class="p-1 rounded hover:bg-white/10 cursor-pointer opacity-75 hover:opacity-100"
            title="撤销此文件改动"
            @click="emit('revertFile', change.id)"
          >
            <Undo2 class="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
