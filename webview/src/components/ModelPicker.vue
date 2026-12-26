<script setup lang="ts">
import { canUseProfile } from '@shared/oauth';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import {
  Check,
  ChevronDown,
  Cpu,
  RefreshCw,
  Search,
  Settings2,
} from 'lucide-vue-next';
import type { ModelOption, ModelProfilePublic } from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  profiles: ModelProfilePublic[];
  activeProfileId: string | null;
  disabled?: boolean;
}>();

const emit = defineEmits<{
  profilesUpdated: [profiles: ModelProfilePublic[], activeProfileId: string | null];
  openSettings: [];
}>();

const open = ref(false);
const searchQuery = ref('');
const customModelInput = ref('');
const refreshingProfileId = ref<string | null>(null);
const fetchStatusMsg = ref<{ profileId: string; ok: boolean; text: string } | null>(null);
const rootRef = ref<HTMLElement | null>(null);

const activeProfile = computed(
  () => props.profiles.find((p) => p.id === props.activeProfileId) ?? props.profiles[0] ?? null,
);

function getModelsForProfile(profile: ModelProfilePublic): ModelOption[] {
  const list = [...(profile.availableModels ?? [])];
  if (profile.protocol !== 'oauth-chatgpt' && profile.modelId && !list.some((m) => m.id === profile.modelId)) {
    list.unshift({ id: profile.modelId });
  }
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) {
    return list;
  }
  return list.filter(
    (m) =>
      m.id.toLowerCase().includes(q) ||
      (m.label && m.label.toLowerCase().includes(q)) ||
      profile.name.toLowerCase().includes(q),
  );
}

const filteredGroups = computed(() =>
  props.profiles
    .map((profile) => ({
      profile,
      models: getModelsForProfile(profile),
    }))
    .filter((group) => group.models.length > 0 || !searchQuery.value.trim()),
);

async function selectModel(profileId: string, modelId: string): Promise<void> {
  const clean = modelId.trim();
  if (!clean) return;
  try {
    if (profileId !== props.activeProfileId && props.profiles.find(p => p.id === profileId)?.planEnabled) {
      await refreshModels(profileId);
    }
    const res = await rpc('profile:selectModel', { profileId, modelId: clean });
    emit('profilesUpdated', res.profiles, res.activeProfileId);
    open.value = false;
    searchQuery.value = '';
    customModelInput.value = '';
  } catch (err) {
    fetchStatusMsg.value = { profileId, ok: false, text: err instanceof Error ? err.message : String(err) };
  }
}

async function applyCustomModel(): Promise<void> {
  if (!activeProfile.value || !customModelInput.value.trim()) {
    return;
  }
  await selectModel(activeProfile.value.id, customModelInput.value.trim());
}

async function refreshModels(profileId: string): Promise<void> {
  refreshingProfileId.value = profileId;
  fetchStatusMsg.value = null;
  try {
    const res = await rpc('profile:fetchModels', { id: profileId });
    emit('profilesUpdated', res.profiles, res.activeProfileId);
    fetchStatusMsg.value = {
      profileId,
      ok: res.ok,
      text: res.ok ? t('modelPicker.syncedModels', { count: res.models.length }) : res.message,
    };
  } catch (err) {
    fetchStatusMsg.value = { profileId, ok: false, text: err instanceof Error ? err.message : String(err) };
  } finally {
    refreshingProfileId.value = null;
  }
}

function toggleOpen(): void {
  if (props.disabled) return;
  if (props.profiles.length === 0) {
    emit('openSettings');
    return;
  }
  open.value = !open.value;
  if (open.value && activeProfile.value && !activeProfile.value.availableModels?.length && canUseProfile(activeProfile.value)) {
    void refreshModels(activeProfile.value.id);
  }
}

function onDocumentClick(e: MouseEvent): void {
  if (!open.value) return;
  if (rootRef.value && !rootRef.value.contains(e.target as Node)) {
    open.value = false;
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && open.value) {
    open.value = false;
  }
}

onMounted(() => {
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onKeydown);
});

onUnmounted(() => {
  document.removeEventListener('click', onDocumentClick);
  document.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <div ref="rootRef" class="relative inline-flex items-center min-w-0">
    <!-- Trigger Pill inside Chat Composer -->
    <button
      type="button"
      class="inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[11px] vc-hover cursor-pointer max-w-[165px] disabled:opacity-50"
      :style="
        activeProfile
          ? { color: 'var(--vc-fg-muted)' }
          : { color: 'var(--vc-warn)' }
      "
      :disabled="disabled"
      :title="
        activeProfile
          ? t('modelPicker.triggerTooltip', {
              profile: activeProfile.name,
              model: activeProfile.modelId,
            })
          : t('modelPicker.configureTooltip')
      "
      @click.stop="toggleOpen"
    >
      <Cpu class="w-3.5 h-3.5 shrink-0 opacity-75" />
      <span class="truncate font-mono">
        {{ activeProfile?.modelId || t(activeProfile?.availableModels?.length ? 'modelPicker.selectModel' : 'modelPicker.configureApi') }}
      </span>
      <ChevronDown class="w-3 h-3 shrink-0 opacity-55" />
    </button>

    <!-- Upward Multi-Model Switcher Popover -->
    <div
      v-if="open"
      class="absolute left-0 bottom-full mb-2 z-30 w-72 max-w-[calc(100vw-24px)] rounded-lg border shadow-2xl overflow-hidden flex flex-col"
      :style="{ backgroundColor: 'var(--vc-bg-elevated)', borderColor: 'var(--vc-border)' }"
      @click.stop
    >
      <!-- Search Bar -->
      <div
        class="flex items-center gap-1.5 px-2.5 py-1.5 border-b"
        :style="{ borderColor: 'var(--vc-border)' }"
      >
        <Search class="w-3.5 h-3.5 opacity-60 shrink-0" />
        <input
          v-model="searchQuery"
          type="text"
          class="flex-1 bg-transparent text-xs outline-none"
          :placeholder="t('modelPicker.searchPlaceholder')"
        />
      </div>

      <!-- Profile Groups & Models -->
      <div class="max-h-64 overflow-y-auto p-1 space-y-1.5">
        <div v-for="group in filteredGroups" :key="group.profile.id" class="space-y-0.5">
          <div class="flex items-center justify-between px-2 py-1 text-[10px] opacity-70">
            <div class="flex items-center gap-1 min-w-0">
              <span class="font-semibold truncate">{{ group.profile.accountLabel || group.profile.name }}</span>
              <span class="opacity-60 font-mono shrink-0">({{ group.profile.protocol }})</span>
            </div>
            <button
              type="button"
              class="inline-flex items-center gap-0.5 px-1 py-0.5 rounded vc-hover cursor-pointer shrink-0"
              :title="t('modelPicker.refreshTooltip')"
              :disabled="refreshingProfileId === group.profile.id"
              @click="refreshModels(group.profile.id)"
            >
              <RefreshCw
                class="w-3 h-3"
                :class="{ 'animate-spin': refreshingProfileId === group.profile.id }"
              />
              <span>{{ t('common.refresh') }}</span>
            </button>
          </div>

          <div
            v-if="fetchStatusMsg && fetchStatusMsg.profileId === group.profile.id"
            class="mx-2 px-1.5 py-0.5 rounded text-[10px]"
            :style="{
              color: fetchStatusMsg.ok ? 'var(--vc-success)' : 'var(--vc-danger)',
              backgroundColor: fetchStatusMsg.ok
                ? 'rgba(74,222,128,0.1)'
                : 'rgba(248,113,113,0.1)',
            }"
          >
            {{ fetchStatusMsg.text }}
          </div>

          <button
            v-for="model in group.models"
            :key="`${group.profile.id}:${model.id}`"
            type="button"
            class="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-left text-[11px] vc-hover cursor-pointer"
            :style="
              group.profile.id === activeProfileId && model.id === group.profile.modelId
                ? { backgroundColor: 'var(--vc-bg-selected)' }
                : {}
            "
            @click="selectModel(group.profile.id, model.id)"
          >
            <div class="min-w-0 flex-1">
              <div class="font-mono truncate">{{ model.id }}</div>
              <div v-if="model.label" class="text-[10px] opacity-60 truncate">{{ model.label }}</div>
            </div>
            <Check
              v-if="group.profile.id === activeProfileId && model.id === group.profile.modelId"
              class="w-3.5 h-3.5 shrink-0"
              :style="{ color: 'var(--vc-brand)' }"
            />
          </button>
        </div>

        <div v-if="filteredGroups.length === 0" class="px-2 py-4 text-center text-xs opacity-60">
          {{ t('modelPicker.noMatches') }}
        </div>
      </div>

      <!-- Custom Model Quick Override + Manage Profiles -->
      <div
        class="border-t p-2 space-y-1.5"
        :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg-subtle)' }"
      >
        <form v-if="activeProfile && activeProfile.protocol !== 'oauth-chatgpt'" class="flex items-center gap-1" @submit.prevent="applyCustomModel">
          <input
            v-model="customModelInput"
            type="text"
            class="flex-1 px-2 py-1 rounded-md border text-[11px] font-mono outline-none"
            :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
            :placeholder="t('modelPicker.customModelPlaceholder')"
          />
          <button
            type="submit"
            class="px-2 py-1 rounded-md text-[11px] cursor-pointer disabled:opacity-40"
            :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
            :disabled="!customModelInput.trim()"
          >
            {{ t('common.switch') }}
          </button>
        </form>
        <button
          type="button"
          class="w-full flex items-center justify-center gap-1 py-1 rounded-md text-[11px] opacity-75 hover:opacity-100 vc-hover cursor-pointer"
          @click="
            open = false;
            emit('openSettings');
          "
        >
          <Settings2 class="w-3.5 h-3.5" />
          <span>{{ t('modelPicker.manageProfiles') }}</span>
        </button>
      </div>
    </div>
  </div>
</template>
