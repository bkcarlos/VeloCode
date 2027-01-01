<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import {
  GripVertical,
  ImageIcon,
  ListOrdered,
  Loader2,
  Navigation,
  Pause,
  Pencil,
  Play,
  Trash2,
} from 'lucide-vue-next';
import type { ChatMessage, MessageQueueState, QueuedMessage } from '@shared/types';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  queue: MessageQueueState;
  sending: ChatMessage[];
  isRunning: boolean;
}>();

const emit = defineEmits<{
  steer: [id: string];
  update: [id: string, text: string];
  remove: [item: QueuedMessage];
  reorder: [orderedIds: string[]];
  resume: [];
  pause: [];
  clear: [];
}>();

const editingId = ref<string | null>(null);
const editDraft = ref('');
const editRef = ref<HTMLTextAreaElement[] | HTMLTextAreaElement | null>(null);
const dragId = ref<string | null>(null);
const dragOverId = ref<string | null>(null);

const hasContent = computed(
  () => props.sending.length > 0 || props.queue.items.length > 0 || props.queue.pendingSteers.length > 0,
);

const pauseLabel = computed(() => {
  switch (props.queue.pauseReason) {
    case 'error':
      return t('queue.pausedError');
    case 'aborted':
      return t('queue.pausedAborted');
    case 'paused':
      return t('queue.pausedBreaker');
    case 'approval':
      return t('queue.pausedApproval');
    case 'manual':
    default:
      return t('queue.pausedManual');
  }
});

function startEdit(item: QueuedMessage): void {
  editingId.value = item.id;
  editDraft.value = item.text;
  void nextTick(() => {
    const el = Array.isArray(editRef.value) ? editRef.value[0] : editRef.value;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  });
}

function commitEdit(): void {
  const id = editingId.value;
  const text = editDraft.value.trim();
  editingId.value = null;
  if (!id || !text) return;
  const current = props.queue.items.find((i) => i.id === id);
  if (current && current.text !== text) {
    emit('update', id, text);
  }
}

function cancelEdit(): void {
  editingId.value = null;
}

function onEditKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    commitEdit();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    cancelEdit();
  }
}

function onDragStart(e: DragEvent, id: string): void {
  dragId.value = id;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
  }
}

function onDragOver(e: DragEvent, id: string): void {
  if (!dragId.value) return;
  e.preventDefault();
  dragOverId.value = id;
}

function onDrop(e: DragEvent, targetId: string): void {
  e.preventDefault();
  const sourceId = dragId.value;
  dragId.value = null;
  dragOverId.value = null;
  if (!sourceId || sourceId === targetId) return;
  const ids = props.queue.items.map((i) => i.id);
  const from = ids.indexOf(sourceId);
  const to = ids.indexOf(targetId);
  if (from < 0 || to < 0) return;
  ids.splice(from, 1);
  ids.splice(to, 0, sourceId);
  emit('reorder', ids);
}

function onDragEnd(): void {
  dragId.value = null;
  dragOverId.value = null;
}

function moveBy(id: string, delta: number): void {
  const ids = props.queue.items.map((i) => i.id);
  const from = ids.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= ids.length) return;
  ids.splice(from, 1);
  ids.splice(to, 0, id);
  emit('reorder', ids);
}

function onItemKeydown(e: KeyboardEvent, id: string): void {
  if (e.altKey && e.key === 'ArrowUp') {
    e.preventDefault();
    moveBy(id, -1);
  } else if (e.altKey && e.key === 'ArrowDown') {
    e.preventDefault();
    moveBy(id, 1);
  }
}
</script>

<template>
  <div
    v-if="hasContent"
    class="mx-3 mb-1.5 rounded-lg border text-[11.5px] overflow-hidden"
    :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg-subtle)' }"
    data-testid="message-queue-panel"
  >
    <!-- Header -->
    <div
      class="flex items-center justify-between gap-2 px-2.5 py-1 border-b"
      :style="{ borderColor: 'var(--vc-border-subtle)', color: 'var(--vc-fg-muted)' }"
    >
      <div class="flex items-center gap-1.5 min-w-0">
        <ListOrdered class="w-3 h-3 shrink-0" :style="{ color: 'var(--vc-brand)' }" />
        <span class="font-medium truncate" :style="{ color: 'var(--vc-fg)' }">
          {{ t('queue.title', { count: queue.items.length + sending.length }) }}
        </span>
        <span v-if="!queue.paused && queue.items.length > 0 && isRunning" class="truncate">
          · {{ t('queue.autoRunHint') }}
        </span>
      </div>
      <div class="flex items-center gap-0.5 shrink-0">
        <button
          v-if="queue.items.length > 0 && !queue.paused"
          type="button"
          class="p-1 rounded vc-hover cursor-pointer"
          :title="t('queue.pauseTitle')"
          @click="emit('pause')"
        >
          <Pause class="w-3 h-3" />
        </button>
        <button
          v-if="queue.items.length > 0"
          type="button"
          class="p-1 rounded vc-hover cursor-pointer"
          :title="t('queue.clearTitle')"
          @click="emit('clear')"
        >
          <Trash2 class="w-3 h-3" />
        </button>
      </div>
    </div>

    <!-- Paused Banner -->
    <div
      v-if="queue.paused && queue.items.length > 0"
      class="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b"
      :style="{
        borderColor: 'var(--vc-border-subtle)',
        backgroundColor: 'var(--vc-warn-soft)',
        color: 'var(--vc-fg)',
      }"
    >
      <div class="min-w-0">
        <div class="font-medium">{{ pauseLabel }}</div>
        <div
          v-if="queue.pauseDetail && queue.pauseReason !== 'approval'"
          class="text-[10.5px] truncate"
          :style="{ color: 'var(--vc-fg-muted)' }"
          :title="queue.pauseDetail"
        >
          {{ queue.pauseDetail }}
        </div>
      </div>
      <button
        v-if="queue.pauseReason !== 'approval'"
        type="button"
        class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium cursor-pointer shrink-0 hover:opacity-90"
        :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
        @click="emit('resume')"
      >
        <Play class="w-3 h-3" />
        <span>{{ isRunning ? t('queue.resumeLater') : t('queue.resumeNow') }}</span>
      </button>
    </div>

    <!-- Pending steering messages (awaiting injection) -->
    <div
      v-for="steer in queue.pendingSteers"
      :key="steer.id"
      class="flex items-start gap-1.5 px-2.5 py-1.5 border-b last:border-b-0"
      :style="{ borderColor: 'var(--vc-border-subtle)' }"
    >
      <Navigation
        class="w-3 h-3 shrink-0 mt-0.5 vc-dot-running"
        :style="{ color: 'var(--vc-brand)' }"
      />
      <div class="min-w-0 flex-1">
        <div class="text-[10px] font-medium" :style="{ color: 'var(--vc-brand)' }">
          {{ t('queue.steerPending') }}
        </div>
        <div class="whitespace-pre-wrap break-words line-clamp-2" :style="{ color: 'var(--vc-fg)' }">
          {{ steer.text }}
        </div>
      </div>
    </div>

    <!-- Do not expose edit/reorder actions until the host has assigned a queue id. -->
    <div v-for="item in sending" :key="item.id" class="flex items-start gap-1.5 px-2.5 py-1.5" role="status" aria-busy="true">
      <Loader2 class="size-3 shrink-0 mt-0.5 animate-spin" :aria-label="t('chat.sending')" />
      <span class="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] line-clamp-3">{{ item.content }}</span>
      <span v-if="item.attachedImages?.length" class="inline-flex items-center gap-1">
        <ImageIcon class="size-3" />{{ item.attachedImages.length }}
      </span>
    </div>

    <!-- Queued follow-up items -->
    <div
      v-for="(item, idx) in queue.items"
      :key="item.id"
      class="group flex items-start gap-1 px-1.5 py-1 border-b last:border-b-0 transition-colors"
      :style="{
        borderColor: 'var(--vc-border-subtle)',
        backgroundColor: dragOverId === item.id ? 'var(--vc-bg-selected)' : undefined,
        opacity: dragId === item.id ? 0.5 : 1,
      }"
      :draggable="editingId !== item.id"
      tabindex="0"
      data-testid="queue-item"
      @dragstart="onDragStart($event, item.id)"
      @dragover="onDragOver($event, item.id)"
      @drop="onDrop($event, item.id)"
      @dragend="onDragEnd"
      @keydown="onItemKeydown($event, item.id)"
    >
      <GripVertical
        class="w-3 h-3 shrink-0 mt-1 cursor-grab opacity-40 group-hover:opacity-80"
        :title="t('queue.dragTitle')"
      />
      <span
        class="font-mono text-[10px] mt-0.5 w-4 text-right shrink-0"
        :style="{ color: 'var(--vc-fg-faint)' }"
      >
        {{ idx + 1 }}
      </span>
      <div class="min-w-0 flex-1">
        <textarea
          v-if="editingId === item.id"
          ref="editRef"
          v-model="editDraft"
          rows="2"
          class="w-full bg-transparent resize-none outline-none rounded border px-1.5 py-1 text-[11.5px] leading-snug"
          :style="{ borderColor: 'var(--vc-brand-border)', color: 'var(--vc-fg)' }"
          @keydown="onEditKeydown"
          @blur="commitEdit"
        />
        <div
          v-else
          class="whitespace-pre-wrap break-words line-clamp-3 leading-snug py-0.5 cursor-text"
          :style="{ color: 'var(--vc-fg)' }"
          :title="t('queue.editTitle')"
          @click="startEdit(item)"
        >
          {{ item.text }}
        </div>
        <div v-if="item.contextLabels?.length || item.images?.length" class="flex flex-wrap gap-1 mt-0.5">
          <span
            v-if="item.images?.length"
            class="px-1 rounded text-[9.5px] inline-flex items-center gap-0.5"
            :style="{ backgroundColor: 'var(--vc-code-bg)', color: 'var(--vc-fg-muted)' }"
          >
            <ImageIcon class="w-2.5 h-2.5" />{{ item.images.length }}
          </span>
          <span
            v-for="label in item.contextLabels"
            :key="label"
            class="px-1 rounded text-[9.5px] font-mono"
            :style="{ backgroundColor: 'var(--vc-code-bg)', color: 'var(--vc-fg-muted)' }"
          >
            {{ label }}
          </span>
        </div>
      </div>
      <div
        v-if="editingId !== item.id"
        class="flex items-center gap-0.5 shrink-0"
        :style="{ color: 'var(--vc-fg-muted)' }"
      >
        <button
          v-if="isRunning"
          type="button"
          class="inline-flex items-center gap-1 px-1 py-0.5 rounded vc-hover cursor-pointer"
          :style="{ color: 'var(--vc-brand)' }"
          data-testid="queue-item-steer"
          @click="emit('steer', item.id)"
        >
          <Navigation class="w-3 h-3" />{{ t('composer.steerLabel') }}
        </button>
        <button
          type="button"
          class="p-1 rounded vc-hover cursor-pointer"
          data-testid="queue-item-edit"
          :aria-label="t('queue.editTitle')"
          :title="t('queue.editTitle')"
          @click="startEdit(item)"
        >
          <Pencil class="w-3 h-3" />
        </button>
        <button
          type="button"
          class="p-1 rounded vc-hover cursor-pointer"
          :aria-label="t('queue.removeTitle')"
          :title="t('queue.removeTitle')"
          data-testid="queue-item-remove"
          @click="emit('remove', item)"
        >
          <Trash2 class="w-3 h-3" />
        </button>
      </div>
    </div>
  </div>
</template>
