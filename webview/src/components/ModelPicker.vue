<script setup lang="ts">
import { canUseProfile, isOAuth } from '@shared/oauth';
import { computed, ref, watch } from 'vue';
import {
  Brain,
  Check,
  ChevronDown,
  RefreshCw,
  Search,
  Settings2,
} from 'lucide-vue-next';
import type { ContextWindowMode, ModelOption, ModelProfilePublic, ReasoningEffort } from '@shared/types';
import { contextWindowOptions } from '@shared/contextWindow';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  profiles: ModelProfilePublic[];
  activeProfileId: string | null;
  disabled?: boolean;
  reasoningEffort: ReasoningEffort;
}>();

const emit = defineEmits<{
  profilesUpdated: [profiles: ModelProfilePublic[], activeProfileId: string | null];
  openSettings: [];
  changeReasoningEffort: [effort: ReasoningEffort];
}>();

const open = defineModel<boolean>('open', { required: true });
const levels: ReasoningEffort[] = ['off', 'low', 'medium', 'high'];
const preview = ref<ReasoningEffort | null>(null);
// The slider edits the saved preference, not the current model's effective level.
const effort = computed(() => preview.value ?? props.reasoningEffort);
watch(open, () => { preview.value = null; });
const levelLabel = computed(() => t(`reasoning.${effort.value}`));

function setEffort(value: ReasoningEffort): void {
  preview.value = null;
  if (!props.disabled && value !== props.reasoningEffort) {
    emit('changeReasoningEffort', value);
  }
}

const searchQuery = ref('');
const refreshingProfileId = ref<string | null>(null);
const fetchStatusMsg = ref<{ profileId: string; ok: boolean; text: string } | null>(null);

const activeProfile = computed(
  () => props.profiles.find((p) => p.id === props.activeProfileId) ?? props.profiles[0] ?? null,
);

const contextModes: ContextWindowMode[] = ['standard', 'maximum'];
const contextWindows = computed(() => {
  const profile = activeProfile.value;
  return contextWindowOptions(profile?.availableModels?.find(m => m.id === profile.modelId));
});
const savingContext = ref(false);
const contextError = ref(false);
const contextOverrideInput = ref('');
watch(() => [activeProfile.value?.id, activeProfile.value?.modelId, open.value], () => {
  contextError.value = false;
  contextOverrideInput.value = String(activeProfile.value?.availableModels?.find(m => m.id === activeProfile.value?.modelId)?.contextWindowOverride ?? '');
});
const hasContextOverride = computed(() => activeProfile.value?.availableModels?.find(m => m.id === activeProfile.value?.modelId)?.contextWindowOverride !== undefined);

function formatWindow(tokens: number): string {
  return tokens % 1000 === 0 ? `${tokens / 1000}K` : tokens.toLocaleString();
}

async function saveContextOverride() {
  const profile = activeProfile.value;
  if (!profile || isOAuth(profile.protocol) || props.disabled || savingContext.value || !!refreshingProfileId.value) return;
  const raw = contextOverrideInput.value.trim();
  const contextWindow = raw === '' ? null : Number(raw);
  if (contextWindow !== null && (!Number.isSafeInteger(contextWindow) || contextWindow < 1000 || contextWindow > 10_000_000)) {
    contextError.value = true;
    return;
  }
  savingContext.value = true;
  contextError.value = false;
  try {
    const res = await rpc('profile:setContextWindowOverride', { profileId: profile.id, modelId: profile.modelId, contextWindow });
    emit('profilesUpdated', res.profiles, res.activeProfileId);
  } catch {
    contextError.value = true;
  } finally {
    savingContext.value = false;
  }
}

async function setContextMode(mode: ContextWindowMode) {
  const profile = activeProfile.value;
  if (!profile || !contextWindows.value || props.disabled || savingContext.value || mode === contextWindows.value.mode) return;
  savingContext.value = true;
  contextError.value = false;
  try {
    const res = await rpc('profile:setContextWindowMode', { profileId: profile.id, modelId: profile.modelId, mode });
    emit('profilesUpdated', res.profiles, res.activeProfileId);
  } catch {
    contextError.value = true;
  } finally {
    savingContext.value = false;
  }
}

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
    searchQuery.value = '';
  } catch (err) {
    fetchStatusMsg.value = { profileId, ok: false, text: err instanceof Error ? err.message : String(err) };
  }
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
</script>

<template>
  <div class="inline-flex items-center min-w-0 max-w-[210px]" @keydown.esc.stop="open = false">
    <!-- Trigger Pill inside Chat Composer -->
    <button
      type="button"
      class="inline-flex items-center min-w-0 px-1 h-7 rounded-md text-xs vc-hover cursor-pointer disabled:opacity-50"
      :style="
        activeProfile
          ? { color: 'var(--vc-fg)' }
          : { color: 'var(--vc-warn)' }
      "
      :disabled="disabled"
      :title="
        activeProfile
          ? t('modelPicker.triggerTooltip', {
              profile: activeProfile.name,
              model: activeProfile.modelId,
              level: levelLabel,
            })
          : t('modelPicker.configureTooltip')
      "
      :aria-expanded="open"
      @click="toggleOpen"
    >
      <span class="truncate">
        {{ activeProfile?.modelId || t(activeProfile?.availableModels?.length ? 'modelPicker.selectModel' : 'modelPicker.configureApi') }}
      </span>
      <span v-if="activeProfile?.modelId" class="ml-1 shrink-0 text-[11px]" :style="{ color: 'var(--vc-fg-muted)' }">· {{ levelLabel }}</span>
      <ChevronDown class="ml-0.5 size-3 shrink-0 opacity-70" />
    </button>

    <!-- Upward Multi-Model Switcher Popover -->
    <div
      v-if="open"
      class="absolute left-0 w-[360px] max-w-full bottom-full mb-2 z-30 max-h-[55vh] rounded-lg border shadow-xl overflow-y-auto flex flex-col"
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
          class="min-w-0 flex-1 bg-transparent text-xs outline-none"
          :placeholder="t('modelPicker.searchPlaceholder')"
        />
      </div>

      <!-- Profile Groups & Models -->
      <div class="min-h-16 max-h-64 overflow-y-auto p-1 space-y-1.5">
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

      <!-- Reasoning Effort + Manage Profiles -->
      <div
        class="shrink-0 border-t p-2 space-y-1.5"
        :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg-subtle)' }"
      >
        <fieldset v-if="activeProfile && !isOAuth(activeProfile.protocol)" class="px-1 space-y-1">
          <legend class="text-[11px] font-medium">{{ t('context.manualWindow') }}</legend>
          <div class="flex items-center gap-1.5">
            <input v-model="contextOverrideInput" type="number" min="1000" max="10000000" step="1000"
              class="min-w-0 flex-1 rounded border px-2 py-1 text-[11px] font-mono"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)', color: 'var(--vc-fg)' }"
              :placeholder="t('context.manualPlaceholder')" :disabled="disabled || savingContext || !!refreshingProfileId"
              :aria-label="t('context.manualWindow')" @keydown.enter.prevent="saveContextOverride" />
            <button type="button" class="rounded px-2 py-1 text-[11px] vc-hover"
              :disabled="disabled || savingContext || !!refreshingProfileId || (contextOverrideInput.trim() === '' && !hasContextOverride)"
              @click="saveContextOverride">{{ contextOverrideInput.trim() === '' && hasContextOverride ? t('context.reset') : t('context.saveOverride') }}</button>
          </div>
          <p class="text-[10.5px] leading-snug" :style="{ color: 'var(--vc-fg-muted)' }">{{ t('context.manualHint') }}</p>
        </fieldset>
        <fieldset v-if="contextWindows && !hasContextOverride" class="px-1 space-y-1" :disabled="disabled || savingContext || !!refreshingProfileId">
          <legend class="text-[11px] font-medium">{{ t('context.window') }}</legend>
          <div class="window-modes">
            <button v-for="mode in contextModes" :key="mode" type="button"
              :aria-pressed="contextWindows.mode === mode" @click="setContextMode(mode)">
              <Check v-if="contextWindows.mode === mode" class="size-3 shrink-0" />
              {{ t(`context.${mode}`) }} · {{ formatWindow(contextWindows[mode]) }}
            </button>
          </div>
          <p class="text-[10.5px] leading-snug" :style="{ color: 'var(--vc-fg-muted)' }">{{ t('context.windowHint') }}</p>
          <p v-if="contextError" role="alert" class="text-[11px]" :style="{ color: 'var(--vc-danger)' }">{{ t('context.windowError') }}</p>
        </fieldset>
        <fieldset class="px-1 pt-1 space-y-1" :disabled="disabled || savingContext || !!refreshingProfileId">
          <div class="flex items-center gap-1.5 text-[11px] font-medium">
            <Brain class="size-3.5" />
            <label for="reasoning-effort">{{ t('reasoning.menuTitle') }}</label>
            <span class="ml-auto" :style="{ color: 'var(--vc-brand)' }">{{ levelLabel }}</span>
          </div>
          <div class="effort-slider" :class="{ 'is-disabled': disabled }">
            <div class="effort-track" aria-hidden="true">
              <div class="effort-fill" :style="{ width: `calc(14px + (100% - 28px) * ${levels.indexOf(effort) / (levels.length - 1)})` }" />
              <div class="effort-ticks">
                <span v-for="level in levels" :key="level" class="effort-tick" />
              </div>
            </div>
            <input
              id="reasoning-effort"
              type="range"
              min="0"
              :max="levels.length - 1"
              step="1"
              :value="levels.indexOf(effort)"
              :aria-valuetext="levelLabel"
              class="effort-range"
              @input="preview = levels[($event.target as HTMLInputElement).valueAsNumber]"
              @change="setEffort(levels[($event.target as HTMLInputElement).valueAsNumber])"
              @pointercancel="preview = null"
            />
          </div>
          <div class="flex justify-between text-[10.5px]">
            <button
              v-for="level in levels"
              :key="level"
              type="button"
              class="cursor-pointer disabled:cursor-not-allowed"
              :style="{ color: effort === level ? 'var(--vc-brand)' : 'var(--vc-fg-muted)' }"
              @click="setEffort(level)"
            >{{ t(`reasoning.${level}`) }}</button>
          </div>
        </fieldset>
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
<style scoped>
.window-modes {
  display: grid; grid-template-columns: 1fr 1fr; gap: 3px; padding: 2px;
  background: var(--vc-bg-input); border: 1px solid var(--vc-border); border-radius: 7px;
}
.window-modes button {
  display: flex; justify-content: center; align-items: center; gap: 4px; padding: 4px;
  font-size: 11px; border-radius: 5px; cursor: pointer; font-variant-numeric: tabular-nums;
}
.window-modes button:hover { background: var(--vc-bg-hover); }
.window-modes button[aria-pressed=true] { background: var(--vc-bg-selected); color: var(--vc-brand); }
.window-modes button:disabled { cursor: default; opacity: 0.6; }
.effort-slider {
  position: relative;
  height: 28px;
}
.effort-slider.is-disabled { opacity: 0.5; }
.effort-track {
  position: absolute;
  inset: 3px 0;
  overflow: hidden;
  border: 1px solid var(--vc-border);
  border-radius: 999px;
  background: var(--vc-bg-input);
  pointer-events: none;
}
.effort-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--vc-brand);
}
.effort-ticks {
  position: absolute;
  inset: 0 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.effort-tick {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--vc-fg);
  opacity: 0.4;
}
.effort-range {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  appearance: none;
  -webkit-appearance: none;
  background: transparent;
  cursor: pointer;
}
.effort-range:focus { outline: none; }
.effort-range:focus-visible { outline: 2px solid var(--vc-focus-border, var(--vc-brand)); outline-offset: 2px; border-radius: 999px; }
.effort-range:disabled { cursor: not-allowed; }
.effort-range::-webkit-slider-runnable-track { height: 28px; background: transparent; }
.effort-range::-webkit-slider-thumb {
  width: 28px;
  height: 28px;
  border: 1px solid rgb(0 0 0 / 12%);
  border-radius: 50%;
  appearance: none;
  -webkit-appearance: none;
  background: #fff;
  box-shadow: 0 1px 3px rgb(0 0 0 / 25%);
}
.effort-range::-moz-range-track { height: 28px; background: transparent; }
.effort-range::-moz-range-thumb {
  width: 26px;
  height: 26px;
  border: 1px solid rgb(0 0 0 / 12%);
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px rgb(0 0 0 / 25%);
}
</style>
