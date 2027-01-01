<script setup lang="ts">
import { computed } from 'vue';
import { AlertTriangle, Check, Copy, Loader2 } from 'lucide-vue-next';
import { splitFileMentions } from '@shared/fileMentions';
import type { ChatMessage } from '@shared/types';
import { useI18n } from '../i18n';
import { attachmentSrc } from '../utils/images';
import CodeRefChip from './CodeRefChip.vue';

const props = defineProps<{ message: ChatMessage; pending?: boolean; copied?: boolean }>();
const emit = defineEmits<{ copy: []; openImage: [index: number] }>();
const { t } = useI18n();

const parts = computed(() => {
  const files = (props.message.attachedContextLabel ?? []).filter(l => l.startsWith('@')).map(l => l.slice(1));
  return splitFileMentions(props.message.content, files);
});

// Inline file mentions and code chips already describe these attachments.
const labels = computed(() => {
  const covered = new Set(parts.value.filter(p => p.file).map(p => `@${p.file}`));
  for (const s of props.message.attachedSnippets ?? []) {
    covered.add(`${s.relativePath}:${s.startLine}-${s.endLine}`);
  }
  return (props.message.attachedContextLabel ?? []).filter(label => !covered.has(label));
});
</script>

<template>
  <div :data-user-msg="message.id" :aria-busy="pending">
    <div class="user-bubble group ml-auto w-fit max-w-[94%] rounded-xl rounded-tr-md border px-3 py-2 space-y-1.5">
      <div v-if="message.content || pending" class="flex items-start gap-2">
        <div class="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] text-[13px] leading-[1.6]">
          <template v-for="(part, i) in parts" :key="i">
            <span v-if="part.file" class="vc-file-mention" :title="part.file" data-no-path-links>{{ part.text }}</span>
            <template v-else>{{ part.text }}</template>
          </template>
        </div>
        <span v-if="pending" role="status" :aria-label="t('chat.sending')" class="prompt-action">
          <Loader2 class="size-3.5 animate-spin" />
        </span>
        <button v-else type="button" class="prompt-action vc-hover cursor-pointer group-hover:opacity-100 focus-visible:opacity-100"
          :class="{ 'opacity-0': !copied }" :title="t('chat.copyPrompt')" :aria-label="t('chat.copyPrompt')" @click="emit('copy')">
          <Check v-if="copied" class="size-3.5" :style="{ color: 'var(--vc-success)' }" />
          <Copy v-else class="size-3.5" />
        </button>
      </div>
      <div v-if="message.attachedImages?.length" class="flex flex-wrap gap-1.5" data-testid="user-images">
        <button v-for="(img, index) in message.attachedImages" :key="img.id" type="button"
          class="size-16 rounded-md border overflow-hidden cursor-zoom-in" :style="{ borderColor: 'var(--vc-border)' }"
          :title="`${img.name ?? ''} ${img.width ?? ''}×${img.height ?? ''}`" @click="emit('openImage', index)">
          <img :src="attachmentSrc(img)" :alt="img.name" class="w-full h-full object-cover" />
        </button>
      </div>
      <div v-if="message.imageNotice" class="flex items-center gap-1 text-[11px]" :style="{ color: 'var(--vc-warn)' }">
        <AlertTriangle class="size-3 shrink-0" />
        <span>{{ message.imageNotice.startsWith('unsupported')
          ? t('image.notSentUnsupported', { model: message.imageNotice.split(':').slice(1).join(':') })
          : t('image.notSentTooLarge') }}</span>
      </div>
      <div v-if="message.attachedSnippets?.length" class="flex flex-col items-start gap-1">
        <CodeRefChip v-for="snippet in message.attachedSnippets" :key="snippet.id" :snippet="snippet" />
      </div>
      <div v-if="labels.length" class="flex flex-wrap gap-1">
        <span v-for="label in labels" :key="label" class="context-label min-w-0 px-1.5 py-0.5 rounded text-[10.5px] font-mono [overflow-wrap:anywhere]">
          {{ label }}
        </span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.user-bubble {
  background: var(--vc-bg-user);
  border-color: var(--vc-border-subtle);
}
.prompt-action {
  display: grid;
  place-items: center;
  flex: none;
  width: 21px;
  height: 21px;
  margin-right: -5px;
  border-radius: 4px;
  color: var(--vc-fg-muted);
}
.context-label {
  background: var(--vc-code-bg);
  color: var(--vc-fg-muted);
}
</style>
