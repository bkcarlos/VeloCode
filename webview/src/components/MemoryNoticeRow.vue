<script setup lang="ts">
import { nextTick, ref } from 'vue';
import { Brain, Pencil, Undo2 } from 'lucide-vue-next';
import type { MemoryNotice } from '@shared/types';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  notice: MemoryNotice;
}>();

const emit = defineEmits<{
  undo: [itemId: string];
  edit: [itemId: string, content: string];
}>();

const editing = ref(false);
const draft = ref('');
const inputRef = ref<HTMLTextAreaElement | null>(null);

function startEdit(): void {
  draft.value = props.notice.content;
  editing.value = true;
  void nextTick(() => inputRef.value?.focus());
}

function commit(): void {
  const text = draft.value.trim();
  editing.value = false;
  if (text && text !== props.notice.content) {
    emit('edit', props.notice.itemId, text);
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    commit();
  } else if (e.key === 'Escape') {
    editing.value = false;
  }
}
</script>

<template>
  <div
    class="flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-[11.5px]"
    :style="{
      borderColor: 'var(--vc-brand-border)',
      backgroundColor: 'var(--vc-brand-soft)',
      opacity: notice.undone ? 0.6 : 1,
    }"
    data-testid="memory-notice"
  >
    <Brain class="w-3.5 h-3.5 shrink-0 mt-0.5" :style="{ color: 'var(--vc-brand)' }" />
    <div class="min-w-0 flex-1">
      <div class="text-[10.5px] font-medium" :style="{ color: 'var(--vc-brand)' }">
        {{
          notice.undone
            ? t('memory.noticeUndone')
            : notice.scope === 'user'
              ? t('memory.noticeSavedUser')
              : t('memory.noticeSavedProject')
        }}
      </div>
      <textarea
        v-if="editing"
        ref="inputRef"
        v-model="draft"
        rows="2"
        class="w-full mt-0.5 bg-transparent resize-none outline-none rounded border px-1.5 py-1"
        :style="{ borderColor: 'var(--vc-brand-border)', color: 'var(--vc-fg)' }"
        @keydown="onKeydown"
        @blur="commit"
      />
      <div
        v-else
        class="whitespace-pre-wrap break-words"
        :class="{ 'line-through': notice.undone }"
        :style="{ color: 'var(--vc-fg)' }"
      >
        {{ notice.content }}
      </div>
    </div>
    <div v-if="!notice.undone && !editing" class="flex items-center gap-0.5 shrink-0">
      <button
        type="button"
        class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10.5px] vc-hover cursor-pointer"
        :style="{ color: 'var(--vc-fg-muted)' }"
        @click="startEdit"
      >
        <Pencil class="w-3 h-3" />
        <span>{{ t('memory.edit') }}</span>
      </button>
      <button
        type="button"
        class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10.5px] vc-hover cursor-pointer"
        :style="{ color: 'var(--vc-fg-muted)' }"
        data-testid="memory-notice-undo"
        @click="emit('undo', notice.itemId)"
      >
        <Undo2 class="w-3 h-3" />
        <span>{{ t('memory.undo') }}</span>
      </button>
    </div>
  </div>
</template>
