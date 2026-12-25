<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  ChevronDown,
  GitBranch,
  History,
  Plus,
  Settings,
  Shield,
  ShieldCheck,
  Trash2,
} from 'lucide-vue-next';
import type { ApprovalMode, SessionSummary } from '@shared/types';

const props = defineProps<{
  sessions: SessionSummary[];
  activeSessionId: string;
  activeSessionTitle: string;
  approvalMode: ApprovalMode;
  isRunning: boolean;
}>();

const emit = defineEmits<{
  newSession: [];
  selectSession: [id: string];
  forkSession: [id: string];
  deleteSession: [id: string];
  toggleApprovalMode: [];
  openSettings: [];
}>();

const showSessions = ref(false);
const displayTitle = computed(() => props.activeSessionTitle || 'New Chat');
</script>

<template>
  <header
    class="relative flex items-center justify-between gap-1.5 px-2.5 py-1.5 border-b shrink-0 select-none"
    :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg)' }"
  >
    <!-- Left: New Session & Session Switcher -->
    <div class="flex items-center gap-1 min-w-0 flex-1">
      <button
        type="button"
        class="p-1 rounded hover:bg-white/10 cursor-pointer shrink-0"
        title="新建对话"
        :disabled="isRunning"
        @click="emit('newSession')"
      >
        <Plus class="w-4 h-4" />
      </button>
      <button
        type="button"
        class="flex items-center gap-1 px-1.5 py-1 rounded hover:bg-white/10 cursor-pointer text-xs min-w-0 max-w-full"
        title="切换当前项目历史会话"
        @click="showSessions = !showSessions"
      >
        <History class="w-3.5 h-3.5 opacity-75 shrink-0" />
        <span class="truncate font-medium">{{ displayTitle }}</span>
        <ChevronDown class="w-3 h-3 opacity-60 shrink-0" />
      </button>
    </div>

    <!-- Right: Approval Mode Toggle & Settings -->
    <div class="flex items-center gap-1 shrink-0">
      <button
        type="button"
        class="flex items-center gap-1 px-1.5 py-1 rounded text-[11px] border cursor-pointer hover:bg-white/10"
        :style="{
          borderColor: 'var(--vc-border)',
          color: approvalMode === 'silent-safe' ? 'var(--vc-success)' : 'var(--vc-warn)',
        }"
        :title="
          approvalMode === 'silent-safe'
            ? '当前：免弹窗模式（常规操作静默放行，仅拦截/确认高危操作）'
            : '当前：严格确认模式（文件修改与终端命令均需内联确认）'
        "
        @click="emit('toggleApprovalMode')"
      >
        <ShieldCheck v-if="approvalMode === 'silent-safe'" class="w-3.5 h-3.5" />
        <Shield v-else class="w-3.5 h-3.5" />
        <span>{{ approvalMode === 'silent-safe' ? '免打扰' : '严格' }}</span>
      </button>
      <button
        type="button"
        class="p-1 rounded hover:bg-white/10 cursor-pointer"
        title="模型与安全设置"
        @click="emit('openSettings')"
      >
        <Settings class="w-4 h-4" />
      </button>
    </div>

    <!-- Session Popover -->
    <div
      v-if="showSessions"
      class="absolute left-2 top-10 z-30 w-64 max-h-72 overflow-y-auto rounded-md border shadow-xl p-1"
      :style="{ backgroundColor: 'var(--vc-bg-elevated)', borderColor: 'var(--vc-border)' }"
    >
      <div class="px-2 py-1 text-[11px] opacity-60 flex items-center justify-between">
        <span>当前项目会话 ({{ sessions.length }})</span>
        <button type="button" class="hover:underline cursor-pointer" @click="showSessions = false">
          关闭
        </button>
      </div>
      <div
        v-for="s in sessions"
        :key="s.id"
        class="group flex items-center justify-between gap-1 px-2 py-1.5 rounded text-xs cursor-pointer hover:bg-white/10"
        :style="s.id === activeSessionId ? { backgroundColor: 'rgba(255,255,255,0.08)' } : {}"
        @click="
          emit('selectSession', s.id);
          showSessions = false;
        "
      >
        <div class="min-w-0 flex-1">
          <div class="truncate font-medium">{{ s.title }}</div>
          <div class="text-[10px] opacity-60">{{ s.messageCount }} 条消息</div>
        </div>
        <div class="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            class="opacity-0 group-hover:opacity-80 hover:opacity-100 p-1 rounded cursor-pointer"
            title="从该会话创建分支 (Fork)"
            :disabled="isRunning"
            @click.stop="
              emit('forkSession', s.id);
              showSessions = false;
            "
          >
            <GitBranch class="w-3 h-3" />
          </button>
          <button
            v-if="sessions.length > 1"
            type="button"
            class="opacity-0 group-hover:opacity-80 hover:opacity-100 p-1 rounded cursor-pointer"
            title="删除会话"
            @click.stop="emit('deleteSession', s.id)"
          >
            <Trash2 class="w-3 h-3" :style="{ color: 'var(--vc-danger)' }" />
          </button>
        </div>
      </div>
    </div>
  </header>
</template>
