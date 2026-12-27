<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { ExternalLink, FileText, Pencil, Plus, Search, Trash2 } from 'lucide-vue-next';
import type { MemoryItem, MemoryScope, MemoryState } from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  state: MemoryState;
}>();

const emit = defineEmits<{
  updated: [state: MemoryState];
}>();

const query = ref('');
const scopeFilter = ref<'all' | MemoryScope>('all');
const newScope = ref<MemoryScope>('project');
const newContent = ref('');
const editingId = ref<string | null>(null);
const editDraft = ref('');
const editRef = ref<HTMLTextAreaElement[] | HTMLTextAreaElement | null>(null);
const error = ref<string | null>(null);
const busy = ref(false);

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  return props.state.items.filter((i) => {
    if (scopeFilter.value !== 'all' && i.scope !== scopeFilter.value) return false;
    if (!q) return true;
    return i.content.toLowerCase().includes(q) || i.source.toLowerCase().includes(q) || i.title.toLowerCase().includes(q);
  });
});

const groups = computed(() => [
  { key: 'project' as const, label: t('memory.projectRules'), items: filtered.value.filter((i) => i.scope === 'project') },
  { key: 'user' as const, label: t('memory.personalPrefs'), items: filtered.value.filter((i) => i.scope === 'user') },
]);

async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
  busy.value = true;
  error.value = null;
  try {
    return await fn();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
    return undefined;
  } finally {
    busy.value = false;
  }
}

async function addItem(): Promise<void> {
  const content = newContent.value.trim();
  if (!content) return;
  const state = await run(() => rpc('memory:add', { scope: newScope.value, content }));
  if (state) {
    newContent.value = '';
    emit('updated', state);
  }
}

async function toggle(item: MemoryItem): Promise<void> {
  const state = await run(() => rpc('memory:update', { id: item.id, enabled: !item.enabled }));
  if (state) emit('updated', state);
}

async function remove(item: MemoryItem): Promise<void> {
  const state = await run(() => rpc('memory:delete', { id: item.id }));
  if (state) emit('updated', state);
}

function startEdit(item: MemoryItem): void {
  editingId.value = item.id;
  editDraft.value = item.content;
  void nextTick(() => {
    const el = Array.isArray(editRef.value) ? editRef.value[0] : editRef.value;
    el?.focus();
  });
}

async function commitEdit(item: MemoryItem): Promise<void> {
  const content = editDraft.value.trim();
  editingId.value = null;
  if (!content || content === item.content) return;
  const state = await run(() => rpc('memory:update', { id: item.id, content }));
  if (state) emit('updated', state);
}

async function openSource(item?: MemoryItem, scope?: MemoryScope): Promise<void> {
  await run(() => rpc('memory:openSource', item ? { id: item.id } : { scope }));
}
</script>

<template>
  <div class="space-y-3 text-xs" data-testid="memory-panel">
    <p class="text-[11px] leading-relaxed" :style="{ color: 'var(--vc-fg-muted)' }">
      {{ t('memory.panelIntro') }}
    </p>

    <div
      v-if="error"
      class="px-2 py-1 rounded text-[11px]"
      :style="{ backgroundColor: 'var(--vc-danger-soft)', color: 'var(--vc-danger)' }"
    >
      {{ error }}
    </div>

    <!-- Add new memory -->
    <div class="rounded-lg border p-2 space-y-1.5" :style="{ borderColor: 'var(--vc-border)' }">
      <div class="flex items-center gap-1.5">
        <span class="font-medium">{{ t('memory.addTitle') }}</span>
        <select
          v-model="newScope"
          class="ml-auto rounded border px-1 py-0.5 text-[11px] outline-none"
          :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
        >
          <option value="project">{{ t('memory.scopeProject') }}</option>
          <option value="user">{{ t('memory.scopeUser') }}</option>
        </select>
      </div>
      <textarea
        v-model="newContent"
        rows="2"
        class="w-full p-1.5 rounded border text-[11.5px] outline-none resize-none"
        :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
        :placeholder="t('memory.addPlaceholder')"
        @keydown.enter.exact.prevent="addItem"
      />
      <div class="flex items-center justify-between">
        <div class="flex gap-2 text-[10.5px]">
          <button v-if="state.projectFile" type="button" :title="state.projectFile" class="cursor-pointer hover:underline" :style="{ color: 'var(--vc-link)' }" @click="openSource(undefined, 'project')">
            MEMORY.md
          </button>
          <button type="button" :title="state.userFile" class="cursor-pointer hover:underline" :style="{ color: 'var(--vc-link)' }" @click="openSource(undefined, 'user')">
            preferences.md
          </button>
        </div>
        <button
          type="button"
          class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium cursor-pointer disabled:opacity-40"
          :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
          :disabled="busy || !newContent.trim()"
          @click="addItem"
        >
          <Plus class="w-3 h-3" />
          <span>{{ t('memory.addBtn') }}</span>
        </button>
      </div>
    </div>

    <!-- Search & filter -->
    <div class="flex items-center gap-1.5">
      <div
        class="flex items-center gap-1 flex-1 rounded border px-1.5"
        :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
      >
        <Search class="w-3 h-3 opacity-60" />
        <input v-model="query" class="flex-1 bg-transparent outline-none py-1 text-[11.5px]" :placeholder="t('memory.searchPlaceholder')" />
      </div>
      <select
        v-model="scopeFilter"
        class="rounded border px-1 py-1 text-[11px] outline-none"
        :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
      >
        <option value="all">{{ t('memory.filterAll') }}</option>
        <option value="project">{{ t('memory.scopeProject') }}</option>
        <option value="user">{{ t('memory.scopeUser') }}</option>
      </select>
    </div>

    <!-- Items grouped by category -->
    <div v-for="group in groups" :key="group.key" class="space-y-1">
      <div class="font-medium text-[11px]" :style="{ color: 'var(--vc-fg-muted)' }">
        {{ group.label }} ({{ group.items.length }})
      </div>
      <div v-if="group.items.length === 0" class="text-[11px] px-1" :style="{ color: 'var(--vc-fg-faint)' }">
        {{ t('memory.empty') }}
      </div>
      <div
        v-for="item in group.items"
        :key="item.id"
        class="group rounded-md border px-2 py-1.5 flex items-start gap-2"
        :style="{ borderColor: 'var(--vc-border-subtle)', opacity: item.enabled ? 1 : 0.55 }"
        data-testid="memory-item"
      >
        <input
          type="checkbox"
          class="mt-0.5 cursor-pointer shrink-0"
          :checked="item.enabled"
          :title="item.enabled ? t('memory.disable') : t('memory.enable')"
          @change="toggle(item)"
        />
        <div class="min-w-0 flex-1">
          <textarea
            v-if="editingId === item.id"
            ref="editRef"
            v-model="editDraft"
            rows="3"
            class="w-full p-1 rounded border text-[11.5px] outline-none resize-y"
            :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-brand-border)' }"
            @keydown.enter.exact.prevent="commitEdit(item)"
            @keydown.esc="editingId = null"
            @blur="commitEdit(item)"
          />
          <template v-else>
            <div v-if="item.kind === 'rule-file'" class="flex items-center gap-1 font-medium">
              <FileText class="w-3 h-3 shrink-0 opacity-70" />
              <span class="truncate">{{ item.title }}</span>
            </div>
            <div
              class="whitespace-pre-wrap break-words text-[11.5px]"
              :class="item.kind === 'rule-file' ? 'line-clamp-3 opacity-80' : ''"
            >
              {{ item.content }}
            </div>
          </template>
          <div class="text-[10px] font-mono mt-0.5 truncate" :style="{ color: 'var(--vc-fg-faint)' }">
            {{ item.source }}{{ item.line ? `:${item.line}` : '' }}{{ item.appliesTo ? ` · ${t('memory.appliesTo', { dir: item.appliesTo })}` : '' }}
          </div>
        </div>
        <div class="flex items-center gap-0.5 shrink-0 opacity-60 group-hover:opacity-100">
          <button v-if="item.editable" type="button" class="p-1 rounded vc-hover cursor-pointer" :title="t('memory.edit')" @click="startEdit(item)">
            <Pencil class="w-3 h-3" />
          </button>
          <button type="button" class="p-1 rounded vc-hover cursor-pointer" :title="t('memory.openSource')" @click="openSource(item)">
            <ExternalLink class="w-3 h-3" />
          </button>
          <button v-if="item.editable" type="button" class="p-1 rounded vc-hover cursor-pointer" :title="t('common.delete')" @click="remove(item)">
            <Trash2 class="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
