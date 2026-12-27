<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import {
  Brain,
  Check,
  Gauge,
  KeyRound,
  Loader2,
  Plug,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  X,
  Zap,
} from 'lucide-vue-next';
import type {
  BudgetMode,
  ExecutionBudgetConfig,
  Locale,
  McpState,
  MemoryState,
  ModelProfilePublic,
  ProtocolType,
  ReasoningEffort,
  SaveProfileInput,
  SecurityPolicyConfig,
  ThinkingDisplayMode,
  ThinkingPreferences,
  ToolHookConfig,
} from '@shared/types';
import { sameOrigin } from '@shared/sameOrigin';
import { canUseProfile, isOAuth, oauthDefaults } from '@shared/oauth';
import { rpc } from '../bridge/vscodeApi';
import { useApprovalModes } from '../useApprovalModes';
import { normalizeApprovalMode } from '@shared/approvalModes';
import type { CanonicalApprovalMode } from '@shared/types';
import { useI18n } from '../i18n';
import MemoryPanel from './MemoryPanel.vue';
import McpPanel from './McpPanel.vue';

const { t, LOCALE_OPTIONS } = useI18n();

const props = defineProps<{
  open: boolean;
  initialTab?: 'profiles' | 'execution' | 'security' | 'memory' | 'mcp';
  locale: Locale;
  profiles: ModelProfilePublic[];
  activeProfileId: string | null;
  securityPolicy: SecurityPolicyConfig;
  executionBudget: ExecutionBudgetConfig;
  thinkingPreferences: ThinkingPreferences;
  memoryState?: MemoryState;
  mcpState?: McpState;
}>();

const emit = defineEmits<{
  close: [];
  localeChange: [locale: Locale];
  profilesUpdated: [profiles: ModelProfilePublic[], activeProfileId: string | null];
  policyUpdated: [policy: SecurityPolicyConfig];
  budgetUpdated: [budget: ExecutionBudgetConfig];
  thinkingPrefsUpdated: [prefs: ThinkingPreferences];
  memoryUpdated: [state: MemoryState];
  mcpUpdated: [state: McpState];
}>();

const activeTab = ref<'profiles' | 'execution' | 'security' | 'memory' | 'mcp'>('profiles');

// Profile Editor Form
const editingId = ref<string | undefined>(undefined);
const form = reactive<{
  name: string;
  protocol: ProtocolType;
  baseUrl: string;
  modelId: string;
  smallFastModelId: string;
  apiKey: string;
}>({
  name: '',
  protocol: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  modelId: 'claude-sonnet-4-5',
  smallFastModelId: '',
  apiKey: '',
});

const savingProfile = ref(false);
const testingId = ref<string | null>(null);
const fetchingModelsId = ref<string | null>(null);
const testResult = ref<{ id: string; ok: boolean; message: string } | null>(null);
const saveFeedback = ref<{ ok: boolean; text: string } | null>(null);

const editingProfile = computed(() =>
  editingId.value ? props.profiles.find((p) => p.id === editingId.value) ?? null : null,
);

function startCreateProfile(): void {
  editingId.value = undefined;
  form.name = t('settings.defaultProfileName');
  form.protocol = 'anthropic';
  form.baseUrl = 'https://api.anthropic.com';
  form.modelId = '';
  form.smallFastModelId = '';
  form.apiKey = '';
  testResult.value = null;
  saveFeedback.value = null;
}

const oauth = computed(() => isOAuth(form.protocol) ? oauthDefaults[form.protocol] : undefined);
const signedIn = computed(() => editingProfile.value?.protocol === form.protocol && editingProfile.value.signedIn);
const chatGPT = computed(() => form.protocol === 'oauth-chatgpt');
const planDisabled = computed(() => chatGPT.value && signedIn.value && !editingProfile.value?.planEnabled);
const needsLogin = computed(() => Boolean(oauth.value && (!signedIn.value || planDisabled.value)));
const needsKey = computed(() => !oauth.value && (!editingProfile.value?.hasApiKey ||
  !sameOrigin(editingProfile.value.baseUrl, form.baseUrl)));

watch(() => form.protocol, (protocol, previous) => {
  saveFeedback.value = null;
  if (isOAuth(protocol) || isOAuth(previous)) {
    form.apiKey = '';
    form.modelId = '';
    form.smallFastModelId = '';
  } else if (!['', 'https://api.anthropic.com', 'https://api.openai.com/v1',
    'https://generativelanguage.googleapis.com/v1beta'].includes(form.baseUrl.trim())) {
    return; // Keep custom gateway URLs when switching between API key protocols.
  }
  const original = editingProfile.value;
  if (original?.protocol === protocol) {
    form.baseUrl = original.baseUrl;
    form.modelId = original.modelId;
    form.smallFastModelId = original.smallFastModelId ?? '';
    return;
  }
  if (isOAuth(protocol)) {
    form.baseUrl = oauthDefaults[protocol].baseUrl;
  } else if (form.protocol === 'openai-chat' || form.protocol === 'openai-responses') {
    form.baseUrl = 'https://api.openai.com/v1';
  } else if (form.protocol === 'google-gemini') {
    form.baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
  } else {
    form.baseUrl = 'https://api.anthropic.com';
  }
}, { flush: 'sync' });

async function signOut(): Promise<void> {
  if (!editingId.value || savingProfile.value) return;
  savingProfile.value = true;
  saveFeedback.value = null;
  testResult.value = null;
  try {
    const res = await rpc('profile:signOut', { id: editingId.value });
    emit('profilesUpdated', res.profiles, res.activeProfileId);
  } catch (err) {
    saveFeedback.value = { ok: false, text: err instanceof Error ? err.message : String(err) };
  } finally {
    savingProfile.value = false;
  }
}

function editProfile(p: ModelProfilePublic): void {
  editingId.value = p.id;
  form.name = p.name;
  form.protocol = p.protocol;
  form.baseUrl = p.baseUrl;
  form.modelId = p.modelId;
  form.smallFastModelId = p.smallFastModelId ?? '';
  form.apiKey = '';
  testResult.value = null;
  saveFeedback.value = null;
}

async function saveProfile(reconnect = false, googleLogin: SaveProfileInput['googleLogin'] = 'gcloud'): Promise<void> {
  if (savingProfile.value) return;
  savingProfile.value = true;
  saveFeedback.value = null;
  const hadEmptyModel = !form.modelId.trim();
  try {
    const payload: SaveProfileInput = {
      id: editingId.value,
      name: form.name,
      protocol: form.protocol,
      baseUrl: form.baseUrl,
      modelId: form.modelId,
      smallFastModelId: form.smallFastModelId || undefined,
      apiKey: oauth.value ? undefined : form.apiKey || undefined,
      signIn: needsLogin.value || reconnect,
      googleLogin: form.protocol === 'oauth-gemini' ? googleLogin : undefined,
    };
    const res = await rpc('profile:save', payload, payload.signIn ? 0 : 15000);
    emit('profilesUpdated', res.profiles, res.activeProfileId);
    form.apiKey = '';
    const saved = editingId.value
      ? res.profiles.find((p) => p.id === editingId.value)
      : res.profiles[res.profiles.length - 1];
    if (saved) {
      editingId.value = saved.id;
      form.modelId = saved.modelId;
    }

    // Unlock Save button immediately; then auto-fetch model list without blocking Save
    savingProfile.value = false;

    if (saved && canUseProfile(saved)) {
      saveFeedback.value = { ok: true, text: t('settings.feedbackSavedFetching') };
      fetchingModelsId.value = saved.id;
      try {
        const fetched = await rpc('profile:fetchModels', { id: saved.id }, 20000);
        emit('profilesUpdated', fetched.profiles, fetched.activeProfileId);
        const updatedSaved = fetched.profiles.find((p) => p.id === saved.id);
        if (updatedSaved?.protocol === 'oauth-chatgpt' && editingId.value === updatedSaved.id) {
          form.modelId = updatedSaved.modelId;
        }
        if (hadEmptyModel && !saved.signedIn && fetched.ok && fetched.models.length === 1 && updatedSaved) {
          const preferred = fetched.models[0];
          const selected = await rpc('profile:selectModel', {
            profileId: saved.id,
            modelId: preferred.id,
          });
          emit('profilesUpdated', selected.profiles, selected.activeProfileId);
          form.modelId = selected.modelId;
        }
        saveFeedback.value = fetched.ok
          ? { ok: true, text: t('settings.feedbackSavedSynced', { count: fetched.models.length }) }
          : { ok: false, text: t('settings.feedbackSavedFetchFailed', { message: fetched.message }) };
      } catch (err) {
        saveFeedback.value = {
          ok: false,
          text: t('settings.feedbackSavedFetchError', {
            message: err instanceof Error ? err.message : String(err),
          }),
        };
      } finally {
        fetchingModelsId.value = null;
      }
    } else if (saved?.signedIn && saved.protocol === 'oauth-chatgpt') {
      saveFeedback.value = { ok: false, text: t('settings.planDisabled') };
    } else {
      saveFeedback.value = { ok: true, text: t('settings.feedbackSaved') };
    }
  } catch (err) {
    saveFeedback.value = {
      ok: false,
      text: t('settings.feedbackSaveFailed', {
        message: err instanceof Error ? err.message : String(err),
      }),
    };
  } finally {
    savingProfile.value = false;
  }
}

async function fetchModelsForProfile(id: string): Promise<void> {
  fetchingModelsId.value = id;
  testResult.value = null;
  try {
    const res = await rpc('profile:fetchModels', { id });
    const refreshed = res.profiles.find(p => p.id === id);
    if (id === editingId.value && refreshed?.protocol === 'oauth-chatgpt') form.modelId = refreshed.modelId;
    emit('profilesUpdated', res.profiles, res.activeProfileId);
    testResult.value = {
      id,
      ok: res.ok,
      message: res.ok ? t('settings.fetchedModelsOk', { count: res.models.length }) : res.message,
    };
  } catch (err) {
    testResult.value = {
      id,
      ok: false,
      message: t('settings.fetchedModelsError', {
        message: err instanceof Error ? err.message : String(err),
      }),
    };
  } finally {
    fetchingModelsId.value = null;
  }
}

async function deleteProfile(id: string): Promise<void> {
  const res = await rpc('profile:delete', { id });
  emit('profilesUpdated', res.profiles, res.activeProfileId);
  if (editingId.value === id) {
    startCreateProfile();
  }
}

async function setActiveProfile(id: string): Promise<void> {
  const res = await rpc('profile:setActive', { id });
  emit('profilesUpdated', props.profiles, res.activeProfileId);
  if (props.profiles.find(p => p.id === id)?.planEnabled) await fetchModelsForProfile(id);
}

async function testProfile(id: string): Promise<void> {
  testingId.value = id;
  testResult.value = null;
  try {
    const res = await rpc('profile:test', { id });
    testResult.value = { id, ok: res.ok, message: res.message };
  } catch (err) {
    testResult.value = {
      id,
      ok: false,
      message: t('settings.testError', {
        message: err instanceof Error ? err.message : String(err),
      }),
    };
  } finally {
    testingId.value = null;
  }
}

// Security Policy form state
const denyPatternsText = ref('');
const askPatternsText = ref('');
const sensitiveFilesText = ref('');
const allowedPrefixesText = ref('');
const visibleHook = ref<string | null>(null);
const hooksDraft = ref<ToolHookConfig[]>([]);
const sandboxEnabled = ref(false);
const sandboxAllowNetwork = ref(true);
const enableWebTools = ref(true);
const savingPolicy = ref(false);
const policySavedToast = ref(false);

const approvalModes = useApprovalModes();
const activeMode = computed(() => normalizeApprovalMode(props.securityPolicy.approvalMode));
async function changeMode(approvalMode: CanonicalApprovalMode): Promise<void> {
  if (savingPolicy.value || approvalMode === activeMode.value) return;
  savingPolicy.value = true;
  try {
    emit('policyUpdated', await rpc('policy:update', { approvalMode }));
  } finally {
    savingPolicy.value = false;
  }
}

function addHookRow(): void {
  hooksDraft.value.push({
    id: `hook_${Date.now().toString(36)}`,
    event: 'afterToolCall',
    toolMatcher: 'Edit|Write',
    command: '',
    enabled: true,
  });
}

function removeHookRow(idx: number): void {
  hooksDraft.value.splice(idx, 1);
}

// Execution Budget form state
const budgetForm = reactive<{
  mode: BudgetMode;
  maxTurns: number;
  maxTokenBudget: number;
  loopBreakerThreshold: number;
}>({
  mode: 'unlimited',
  maxTurns: 0,
  maxTokenBudget: 0,
  loopBreakerThreshold: 4,
});
const savingBudget = ref(false);
const budgetSavedToast = ref(false);

// Thinking & Display Preferences form state
const thinkingForm = reactive<{
  reasoningEffort: ReasoningEffort;
  displayMode: ThinkingDisplayMode;
}>({
  reasoningEffort: 'medium',
  displayMode: 'auto-collapse',
});
const savingThinking = ref(false);
const thinkingSavedToast = ref(false);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      if (props.initialTab) {
        activeTab.value = props.initialTab;
      }
      denyPatternsText.value = props.securityPolicy.customDenyPatterns.join('\n');
      askPatternsText.value = props.securityPolicy.customAskPatterns.join('\n');
      sensitiveFilesText.value = props.securityPolicy.sensitiveFilePatterns.join('\n');
      allowedPrefixesText.value = (props.securityPolicy.allowedCommandPrefixes ?? []).join('\n');
      visibleHook.value = null;
      hooksDraft.value = (props.securityPolicy.hooks ?? []).map((h) => ({ ...h }));
      sandboxEnabled.value = Boolean(props.securityPolicy.sandbox?.enabled);
      sandboxAllowNetwork.value = props.securityPolicy.sandbox?.allowNetwork !== false;
      enableWebTools.value = props.securityPolicy.enableWebTools !== false;
      budgetForm.mode = props.executionBudget.mode;
      budgetForm.maxTurns = props.executionBudget.maxTurns;
      budgetForm.maxTokenBudget = props.executionBudget.maxTokenBudget;
      budgetForm.loopBreakerThreshold = props.executionBudget.loopBreakerThreshold;
      thinkingForm.reasoningEffort = props.thinkingPreferences.reasoningEffort;
      thinkingForm.displayMode = props.thinkingPreferences.displayMode;
      if (editingProfile.value && !form.modelId.trim()) {
        form.modelId = editingProfile.value.modelId;
      } else if (props.profiles.length > 0 && !editingId.value) {
        const active =
          props.profiles.find((p) => p.id === props.activeProfileId) ?? props.profiles[0];
        if (active) editProfile(active);
      } else if (props.profiles.length === 0) {
        startCreateProfile();
      }
    }
  },
  { immediate: true },
);

async function saveThinkingPreferences(): Promise<void> {
  savingThinking.value = true;
  try {
    const updated = await rpc('thinking:update', {
      reasoningEffort: thinkingForm.reasoningEffort,
      displayMode: thinkingForm.displayMode,
    });
    thinkingForm.reasoningEffort = updated.reasoningEffort;
    thinkingForm.displayMode = updated.displayMode;
    emit('thinkingPrefsUpdated', updated);
    thinkingSavedToast.value = true;
    setTimeout(() => {
      thinkingSavedToast.value = false;
    }, 1500);
  } finally {
    savingThinking.value = false;
  }
}

async function saveBudget(): Promise<void> {
  savingBudget.value = true;
  try {
    const updated = await rpc('budget:update', {
      mode: budgetForm.mode,
      maxTurns: Math.max(0, Math.floor(Number(budgetForm.maxTurns) || 0)),
      maxTokenBudget: Math.max(0, Math.floor(Number(budgetForm.maxTokenBudget) || 0)),
      loopBreakerThreshold: Math.max(
        3,
        Math.min(10, Math.floor(Number(budgetForm.loopBreakerThreshold) || 4)),
      ),
    });
    budgetForm.mode = updated.mode;
    budgetForm.maxTurns = updated.maxTurns;
    budgetForm.maxTokenBudget = updated.maxTokenBudget;
    budgetForm.loopBreakerThreshold = updated.loopBreakerThreshold;
    emit('budgetUpdated', updated);
    budgetSavedToast.value = true;
    setTimeout(() => {
      budgetSavedToast.value = false;
    }, 1500);
  } finally {
    savingBudget.value = false;
  }
}

async function savePolicy(): Promise<void> {
  savingPolicy.value = true;
  try {
    const parseLines = (raw: string) =>
      raw
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    const updated = await rpc('policy:update', {
      customDenyPatterns: parseLines(denyPatternsText.value),
      customAskPatterns: parseLines(askPatternsText.value),
      sensitiveFilePatterns: parseLines(sensitiveFilesText.value),
      allowedCommandPrefixes: parseLines(allowedPrefixesText.value),
      hooks: hooksDraft.value
        .map((h, i) => ({
          ...h,
          id: h.id?.trim() || `hook_${i + 1}`,
          toolMatcher: h.toolMatcher?.trim() || '*',
          command: h.command?.trim() || '',
        }))
        .filter((h) => h.command.length > 0),
      sandbox: {
        enabled: sandboxEnabled.value,
        allowNetwork: sandboxAllowNetwork.value,
      },
      enableWebTools: enableWebTools.value,
    });
    emit('policyUpdated', updated);
    policySavedToast.value = true;
    setTimeout(() => {
      policySavedToast.value = false;
    }, 1500);
  } finally {
    savingPolicy.value = false;
  }
}
function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && props.open) {
    emit('close');
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
});

onUnmounted(() => {
  document.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <div
    v-if="open"
    class="absolute inset-0 z-40 flex flex-col"
    :style="{ backgroundColor: 'var(--vc-bg)' }"
  >
    <!-- Header -->
    <div
      class="flex items-center justify-between px-3 py-2 border-b shrink-0"
      :style="{ borderColor: 'var(--vc-border)' }"
    >
      <div class="flex items-center gap-2 text-xs font-semibold">
        <span>{{ t('settings.title') }}</span>
      </div>
      <div class="flex items-center gap-2">
        <!-- Quick Language Switcher -->
        <div
          class="inline-flex items-center rounded-md border p-0.5 text-[10.5px]"
          :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
          :title="t('settings.languageLabel')"
        >
          <button
            v-for="opt in LOCALE_OPTIONS"
            :key="opt.value"
            type="button"
            :title="opt.label"
            :aria-label="opt.label"
            :aria-pressed="locale === opt.value"
            class="min-w-7 px-1.5 py-0.5 rounded cursor-pointer transition-colors"
            :style="
              locale === opt.value
                ? { backgroundColor: 'var(--vc-brand)', color: '#ffffff' }
                : { color: 'var(--vc-fg-muted)' }
            "
            @click="emit('localeChange', opt.value)"
          >
            {{ opt.value === 'en' ? 'EN' : '简' }}
          </button>
        </div>
        <button
          type="button"
          class="p-1 rounded-md vc-hover cursor-pointer"
          :title="t('common.close')"
          @click="emit('close')"
        >
          <X class="w-4 h-4" />
        </button>
      </div>
    </div>

    <!-- Tabs -->
    <div class="flex border-b px-2 pt-1 gap-1 shrink-0 overflow-x-auto whitespace-nowrap" :style="{ borderColor: 'var(--vc-border)' }">
      <button
        type="button"
        class="flex items-center gap-1.5 px-2.5 py-1.5 text-xs border-b-2 cursor-pointer"
        :style="
          activeTab === 'profiles'
            ? { borderColor: 'var(--vc-brand)', color: 'var(--vc-fg)' }
            : { borderColor: 'transparent', color: 'var(--vc-fg-muted)' }
        "
        @click="activeTab = 'profiles'"
      >
        <KeyRound class="w-3.5 h-3.5" />
        <span>{{ t('settings.tabProfiles') }}</span>
      </button>
      <button
        type="button"
        class="flex items-center gap-1.5 px-2.5 py-1.5 text-xs border-b-2 cursor-pointer"
        :style="
          activeTab === 'execution'
            ? { borderColor: 'var(--vc-brand)', color: 'var(--vc-fg)' }
            : { borderColor: 'transparent', color: 'var(--vc-fg-muted)' }
        "
        @click="activeTab = 'execution'"
      >
        <Gauge class="w-3.5 h-3.5" />
        <span>{{ t('settings.tabExecution') }}</span>
      </button>
      <button
        type="button"
        class="flex items-center gap-1.5 px-2.5 py-1.5 text-xs border-b-2 cursor-pointer"
        :style="
          activeTab === 'security'
            ? { borderColor: 'var(--vc-brand)', color: 'var(--vc-fg)' }
            : { borderColor: 'transparent', color: 'var(--vc-fg-muted)' }
        "
        @click="activeTab = 'security'"
      >
        <Shield class="w-3.5 h-3.5" />
        <span>{{ t('settings.tabSecurity') }}</span>
      </button>
      <button
        type="button"
        class="flex items-center gap-1.5 px-2.5 py-1.5 text-xs border-b-2 cursor-pointer"
        :style="
          activeTab === 'memory'
            ? { borderColor: 'var(--vc-brand)', color: 'var(--vc-fg)' }
            : { borderColor: 'transparent', color: 'var(--vc-fg-muted)' }
        "
        @click="activeTab = 'memory'"
      >
        <Brain class="w-3.5 h-3.5" />
        <span>{{ t('settings.tabMemory') }}</span>
      </button>
      <button
        type="button"
        class="flex items-center gap-1.5 px-2.5 py-1.5 text-xs border-b-2 cursor-pointer"
        :style="
          activeTab === 'mcp'
            ? { borderColor: 'var(--vc-brand)', color: 'var(--vc-fg)' }
            : { borderColor: 'transparent', color: 'var(--vc-fg-muted)' }
        "
        @click="activeTab = 'mcp'"
      >
        <Plug class="w-3.5 h-3.5" />
        <span>MCP</span>
      </button>
    </div>

    <!-- Body -->
    <div class="flex-1 overflow-y-auto p-3 space-y-4">
      <!-- Profiles Tab -->
      <fieldset v-if="activeTab === 'profiles'" class="min-w-0 space-y-4" :disabled="savingProfile">
        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <span class="text-xs font-medium opacity-80">{{ t('settings.savedProfilesTitle') }}</span>
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] border vc-hover cursor-pointer"
              :style="{ borderColor: 'var(--vc-border)' }"
              @click="startCreateProfile"
            >
              <Plus class="w-3 h-3" />
              <span>{{ t('common.new') }}</span>
            </button>
          </div>

          <div v-if="profiles.length === 0" class="text-xs opacity-60 py-2">
            {{ t('settings.noProfiles') }}
          </div>

          <div
            v-for="p in profiles"
            :key="p.id"
            class="rounded-lg border p-2.5 text-xs space-y-1.5 cursor-pointer"
            :style="{
              borderColor: p.id === activeProfileId ? 'var(--vc-brand-border)' : 'var(--vc-border)',
              backgroundColor: 'var(--vc-bg-elevated)',
            }"
            @click="!savingProfile && editProfile(p)"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="font-medium truncate">
                  {{ p.name }}
                  <span
                    v-if="p.id === activeProfileId"
                    class="ml-1 px-1.5 py-0.2 rounded text-[10px]"
                    :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
                  >
                    {{ t('settings.activeBadge') }}
                  </span>
                </div>
                <div class="text-[11px] opacity-65 font-mono truncate">
                  {{ p.accountLabel || p.modelId }} · {{ p.accountLabel ? p.modelId : p.baseUrl }}
                </div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button
                  v-if="p.id !== activeProfileId"
                  type="button"
                  class="px-1.5 py-0.5 rounded text-[11px] border vc-hover cursor-pointer"
                  :style="{ borderColor: 'var(--vc-border)' }"
                  @click.stop="setActiveProfile(p.id)"
                >
                  {{ t('common.enable') }}
                </button>
                <button
                  type="button"
                  class="p-1 rounded vc-hover cursor-pointer"
                  :title="t('settings.fetchModelsTooltip')"
                  :disabled="fetchingModelsId === p.id"
                  @click.stop="fetchModelsForProfile(p.id)"
                >
                  <RefreshCw
                    class="w-3.5 h-3.5"
                    :class="{ 'animate-spin': fetchingModelsId === p.id }"
                  />
                </button>
                <button
                  type="button"
                  class="p-1 rounded vc-hover cursor-pointer"
                  :title="t('settings.testConnTooltip')"
                  :disabled="testingId === p.id"
                  @click.stop="testProfile(p.id)"
                >
                  <Loader2 v-if="testingId === p.id" class="w-3.5 h-3.5 animate-spin" />
                  <Zap v-else class="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  class="p-1 rounded vc-hover cursor-pointer"
                  :title="t('settings.deleteProfileTooltip')"
                  @click.stop="deleteProfile(p.id)"
                >
                  <Trash2 class="w-3.5 h-3.5" :style="{ color: 'var(--vc-danger)' }" />
                </button>
              </div>
            </div>

            <div class="text-[10px] opacity-60 flex items-center justify-between">
              <span>
                {{ t('settings.protocolLabel') }}: {{ p.protocol }}
                <template v-if="p.availableModels?.length">
                  · {{ t('settings.modelsCount', { count: p.availableModels.length }) }}
                </template>
              </span>
              <span v-if="isOAuth(p.protocol)">{{ p.planEnabled ? t('settings.usingChatGPTPlan') : p.signedIn ? t('settings.signedIn') : t('settings.signedOut') }}</span>
              <span v-else>{{ t('settings.keyLabel') }}: {{ p.hasApiKey ? p.maskedApiKey : t('common.notSet') }}</span>
            </div>

            <div
              v-if="testResult && testResult.id === p.id"
              class="text-[11px] px-2 py-1 rounded"
              :style="{
                backgroundColor: testResult.ok ? 'rgba(74,222,128,0.12)' : 'rgba(248,113,113,0.12)',
                color: testResult.ok ? 'var(--vc-success)' : 'var(--vc-danger)',
              }"
            >
              {{ testResult.message }}
            </div>
          </div>
        </div>

        <!-- Editor Form -->
        <form
          class="rounded-md border p-3 space-y-2.5 text-xs"
          :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
          @submit.prevent="saveProfile()"
        >
          <div class="font-medium">
            {{ editingId ? t('settings.editProfileHeading') : t('settings.newProfileHeading') }}
          </div>

          <label class="block space-y-1">
            <span class="opacity-75">{{ t('settings.fieldName') }}</span>
            <input
              v-model="form.name"
              type="text"
              required
              class="w-full px-2 py-1.5 rounded border outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              :placeholder="t('settings.fieldNamePlaceholder')"
            />
          </label>

          <label class="block space-y-1">
            <span class="opacity-75">{{ t('settings.fieldProtocol') }}</span>
            <select
              v-model="form.protocol"
              class="w-full px-2 py-1.5 rounded border outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
            >
              <option value="anthropic">{{ t('settings.protoAnthropic') }}</option>
              <option value="openai-chat">{{ t('settings.protoOpenAiChat') }}</option>
              <option value="openai-responses">{{ t('settings.protoOpenAiResponses') }}</option>
              <option value="google-gemini">{{ t('settings.protoGemini') }}</option>
              <option value="oauth-gemini">{{ t('settings.protoOAuthGemini') }}</option>
              <option value="oauth-chatgpt">{{ t('settings.protoOAuthChatGpt') }}</option>
            </select>
          </label>

          <div v-if="oauth" class="rounded border p-2 space-y-1.5" :style="{ borderColor: 'var(--vc-border)' }">
            <div class="flex items-center justify-between gap-2">
              <span class="font-medium">{{ signedIn ? t('settings.signedIn') : t('settings.signedOut') }}</span>
              <button v-if="signedIn" type="button" class="underline cursor-pointer" @click="signOut">
                {{ t('settings.signOut') }}
              </button>
            </div>
            <p class="text-[11px] opacity-75 leading-relaxed">
              {{ form.protocol === 'oauth-gemini' ? t('settings.googleLoginHint') : planDisabled ? t('settings.planDisabled') : t('settings.chatGPTLoginHint') }}
            </p>
            <div class="flex flex-wrap gap-x-3 gap-y-1">
              <button v-if="chatGPT" type="button" class="underline cursor-pointer" @click="rpc('profile:manageChatGPTUsage')">
                {{ t('settings.manageUsage') }}
              </button>
              <button v-if="signedIn && !planDisabled" type="button" class="underline cursor-pointer" @click="saveProfile(true)">
                {{ t('settings.reconnect') }}
              </button>
              <button
                v-if="form.protocol === 'oauth-gemini'"
                type="button"
                class="underline cursor-pointer"
                @click="saveProfile(true, 'json')"
              >
                {{ t('settings.googleJsonLogin') }}
              </button>
            </div>
          </div>
          <label v-else class="block space-y-1">
            <span class="opacity-75">{{ t('settings.fieldBaseUrl') }}</span>
            <input
              v-model="form.baseUrl"
              type="url"
              required
              class="w-full px-2 py-1.5 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              :placeholder="
                form.protocol === 'openai-chat' || form.protocol === 'openai-responses'
                  ? t('settings.baseUrlPlaceholderOpenAi')
                  : form.protocol === 'google-gemini'
                    ? 'https://generativelanguage.googleapis.com/v1beta'
                    : 'https://api.anthropic.com'
              "
            />
          </label>

          <label v-if="chatGPT && signedIn && editingProfile?.availableModels?.length" class="block space-y-1">
            <span class="opacity-75">{{ t('settings.chatGPTModel') }}</span>
            <select
              v-model="form.modelId" class="w-full px-2 py-1.5 rounded border outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
            >
              <option v-for="m in editingProfile.availableModels" :key="m.id" :value="m.id">{{ m.label || m.id }}</option>
            </select>
          </label>
          <label v-else-if="!chatGPT" class="block space-y-1">
            <span class="opacity-75">{{ oauth ? t('settings.oauthModel') : t('settings.fieldModelId') }}</span>
            <input
              v-model="form.modelId"
              type="text"
              list="velocode-fetched-models"
              class="w-full px-2 py-1.5 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              :placeholder="oauth?.modelId ?? (
                form.protocol === 'openai-chat' || form.protocol === 'openai-responses'
                  ? t('settings.modelPlaceholderOpenAi')
                  : form.protocol === 'google-gemini'
                    ? t('settings.modelPlaceholderGemini')
                    : t('settings.modelPlaceholderAnthropic'))
              "
            />
          </label>
          <label class="block space-y-1">
            <span class="opacity-75">{{ t('settings.fastModelId') }}</span>
            <input
              v-model.trim="form.smallFastModelId"
              list="velocode-fetched-models"
              class="w-full px-2 py-1.5 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
            />
            <datalist id="velocode-fetched-models">
              <option
                v-for="m in editingProfile?.protocol === form.protocol ? editingProfile.availableModels ?? [] : []"
                :key="m.id"
                :value="m.id"
              />
            </datalist>
          </label>

          <label v-if="!oauth" class="block space-y-1">
            <span class="opacity-75">
              {{ t('settings.fieldApiKey') }}{{ !needsKey ? t('settings.fieldApiKeyKeepHint') : '' }}
            </span>
            <input
              v-model="form.apiKey"
              type="password"
              :required="needsKey"
              class="w-full px-2 py-1.5 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              placeholder="sk-..."
            />
          </label>

          <button
            type="submit"
            class="w-full py-1.5 rounded-md font-medium cursor-pointer flex items-center justify-center gap-1.5 transition-opacity hover:opacity-90"
            :style="{ backgroundColor: chatGPT && needsLogin ? '#111111' : 'var(--vc-brand)', color: '#ffffff' }"
            :disabled="savingProfile"
          >
            <Loader2 v-if="savingProfile" class="w-3.5 h-3.5 animate-spin" />
            <span v-if="needsLogin">
              {{ form.protocol === 'oauth-gemini' ? t('settings.googleSignIn') : t('settings.continueChatGPT') }}
            </span>
            <span v-else>{{ editingId ? t('settings.btnUpdateProfile') : t('settings.btnSaveProfile') }}</span>
          </button>

          <div
            v-if="saveFeedback"
            class="text-[11px] px-2 py-1 rounded break-words"
            :style="{
              backgroundColor: saveFeedback.ok ? 'rgba(74,222,128,0.12)' : 'rgba(248,113,113,0.12)',
              color: saveFeedback.ok ? 'var(--vc-success)' : 'var(--vc-danger)',
            }"
          >
            {{ saveFeedback.text }}
          </div>
        </form>
      </fieldset>

      <!-- Execution Budget Tab -->
      <template v-else-if="activeTab === 'execution'">
        <div class="space-y-3 text-xs">
          <div
            class="rounded-md border p-2.5 space-y-1"
            :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
          >
            <div class="font-medium">{{ t('budget.introTitle') }}</div>
            <p class="opacity-75 text-[11px] leading-relaxed">
              {{ t('budget.introDesc') }}
            </p>
          </div>

          <div class="space-y-1.5">
            <div class="font-medium">{{ t('budget.modeLabel') }}</div>
            <button
              type="button"
              class="w-full text-left rounded-lg border p-2.5 space-y-0.5 cursor-pointer vc-hover"
              :style="{
                borderColor:
                  budgetForm.mode === 'unlimited' ? 'var(--vc-brand-border)' : 'var(--vc-border)',
                backgroundColor:
                  budgetForm.mode === 'unlimited' ? 'var(--vc-brand-soft)' : 'var(--vc-bg-elevated)',
              }"
              @click="budgetForm.mode = 'unlimited'"
            >
              <div class="flex items-center justify-between">
                <span class="font-medium">{{ t('budget.modeUnlimited') }}</span>
                <span
                  v-if="budgetForm.mode === 'unlimited'"
                  class="w-2 h-2 rounded-full"
                  :style="{ backgroundColor: 'var(--vc-brand)' }"
                />
              </div>
              <div class="text-[11px]" :style="{ color: 'var(--vc-fg-muted)' }">
                {{ t('budget.modeUnlimitedDesc') }}
              </div>
            </button>

            <button
              type="button"
              class="w-full text-left rounded-lg border p-2.5 space-y-0.5 cursor-pointer vc-hover"
              :style="{
                borderColor:
                  budgetForm.mode === 'custom' ? 'var(--vc-brand-border)' : 'var(--vc-border)',
                backgroundColor:
                  budgetForm.mode === 'custom' ? 'var(--vc-brand-soft)' : 'var(--vc-bg-elevated)',
              }"
              @click="budgetForm.mode = 'custom'"
            >
              <div class="flex items-center justify-between">
                <span class="font-medium">{{ t('budget.modeCustom') }}</span>
                <span
                  v-if="budgetForm.mode === 'custom'"
                  class="w-2 h-2 rounded-full"
                  :style="{ backgroundColor: 'var(--vc-brand)' }"
                />
              </div>
              <div class="text-[11px]" :style="{ color: 'var(--vc-fg-muted)' }">
                {{ t('budget.modeCustomDesc') }}
              </div>
            </button>
          </div>

          <div
            v-if="budgetForm.mode === 'custom'"
            class="rounded-md border p-2.5 space-y-2.5"
            :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
          >
            <label class="block space-y-1">
              <span class="opacity-80">{{ t('budget.maxTurnsLabel') }}</span>
              <input
                v-model.number="budgetForm.maxTurns"
                type="number"
                min="0"
                step="10"
                class="w-full px-2 py-1.5 rounded border font-mono text-[11px] outline-none"
                :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
                :placeholder="t('budget.maxTurnsPlaceholder')"
              />
            </label>

            <label class="block space-y-1">
              <span class="opacity-80">{{ t('budget.maxTokensLabel') }}</span>
              <input
                v-model.number="budgetForm.maxTokenBudget"
                type="number"
                min="0"
                step="10000"
                class="w-full px-2 py-1.5 rounded border font-mono text-[11px] outline-none"
                :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
                :placeholder="t('budget.maxTokensPlaceholder')"
              />
            </label>
          </div>

          <label class="block space-y-1">
            <span class="font-medium">{{ t('budget.loopThresholdLabel') }}</span>
            <input
              v-model.number="budgetForm.loopBreakerThreshold"
              type="number"
              min="3"
              max="10"
              class="w-full px-2 py-1.5 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
            />
            <p class="text-[11px] opacity-70 leading-relaxed">
              {{ t('budget.loopThresholdHint') }}
            </p>
          </label>

          <button
            type="button"
            class="w-full py-1.5 rounded-md font-medium cursor-pointer flex items-center justify-center gap-1.5 transition-opacity hover:opacity-90"
            :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
            :disabled="savingBudget"
            @click="saveBudget"
          >
            <Check v-if="budgetSavedToast" class="w-3.5 h-3.5" />
            <span>{{ budgetSavedToast ? t('budget.btnSaved') : t('budget.btnSave') }}</span>
          </button>

          <!-- Thinking Chain & Intent Display Preferences -->
          <div
            class="pt-3 mt-1 border-t space-y-3"
            :style="{ borderColor: 'var(--vc-border)' }"
          >
            <div
              class="rounded-md border p-2.5 space-y-1"
              :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
            >
              <div class="font-medium">{{ t('thinkingPrefs.title') }}</div>
              <p class="opacity-75 text-[11px] leading-relaxed">
                {{ t('thinkingPrefs.desc') }}
              </p>
            </div>

            <div class="space-y-1.5">
              <div class="font-medium">{{ t('thinkingPrefs.effortLabel') }}</div>
              <div class="grid grid-cols-4 gap-1">
                <button
                  v-for="lvl in (['off', 'low', 'medium', 'high'] as const)"
                  :key="lvl"
                  type="button"
                  class="py-1.5 px-2 rounded-md border text-[11px] font-medium cursor-pointer vc-hover"
                  :style="
                    thinkingForm.reasoningEffort === lvl
                      ? {
                          borderColor: 'var(--vc-brand-border)',
                          backgroundColor: 'var(--vc-brand-soft)',
                          color: 'var(--vc-fg)',
                        }
                      : {
                          borderColor: 'var(--vc-border)',
                          backgroundColor: 'var(--vc-bg-elevated)',
                          color: 'var(--vc-fg-muted)',
                        }
                  "
                  @click="thinkingForm.reasoningEffort = lvl"
                >
                  {{
                    lvl === 'off'
                      ? t('thinkingPrefs.effortOff')
                      : lvl === 'low'
                        ? t('thinkingPrefs.effortLow')
                        : lvl === 'medium'
                          ? t('thinkingPrefs.effortMedium')
                          : t('thinkingPrefs.effortHigh')
                  }}
                </button>
              </div>
            </div>

            <div class="space-y-1.5">
              <div class="font-medium">{{ t('thinkingPrefs.displayLabel') }}</div>
              <button
                v-for="mode in (['auto-collapse', 'always-expand', 'intent-only'] as const)"
                :key="mode"
                type="button"
                class="w-full text-left rounded-lg border p-2.5 space-y-0.5 cursor-pointer vc-hover"
                :style="{
                  borderColor:
                    thinkingForm.displayMode === mode ? 'var(--vc-brand-border)' : 'var(--vc-border)',
                  backgroundColor:
                    thinkingForm.displayMode === mode ? 'var(--vc-brand-soft)' : 'var(--vc-bg-elevated)',
                }"
                @click="thinkingForm.displayMode = mode"
              >
                <div class="flex items-center justify-between">
                  <span class="font-medium">
                    {{
                      mode === 'auto-collapse'
                        ? t('thinkingPrefs.modeAutoCollapse')
                        : mode === 'always-expand'
                          ? t('thinkingPrefs.modeAlwaysExpand')
                          : t('thinkingPrefs.modeIntentOnly')
                    }}
                  </span>
                  <span
                    v-if="thinkingForm.displayMode === mode"
                    class="w-2 h-2 rounded-full"
                    :style="{ backgroundColor: 'var(--vc-brand)' }"
                  />
                </div>
                <div class="text-[11px]" :style="{ color: 'var(--vc-fg-muted)' }">
                  {{
                    mode === 'auto-collapse'
                      ? t('thinkingPrefs.modeAutoCollapseDesc')
                      : mode === 'always-expand'
                        ? t('thinkingPrefs.modeAlwaysExpandDesc')
                        : t('thinkingPrefs.modeIntentOnlyDesc')
                  }}
                </div>
              </button>
            </div>

            <button
              type="button"
              class="w-full py-1.5 rounded-md font-medium cursor-pointer flex items-center justify-center gap-1.5 transition-opacity hover:opacity-90"
              :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
              :disabled="savingThinking"
              @click="saveThinkingPreferences"
            >
              <Check v-if="thinkingSavedToast" class="w-3.5 h-3.5" />
              <span>{{ thinkingSavedToast ? t('thinkingPrefs.btnSaved') : t('thinkingPrefs.btnSave') }}</span>
            </button>
          </div>
        </div>
      </template>

      <!-- Security Tab -->
      <template v-else-if="activeTab === 'security'">
        <div class="space-y-3 text-xs">
          <div
            class="rounded-md border p-2.5 space-y-1"
            :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
          >
            <div class="font-medium">{{ t('security.introTitle') }}</div>
            <p class="opacity-75 text-[11px] leading-relaxed">
              {{ t('security.introDesc') }}
            </p>
          </div>

          <fieldset class="rounded-md border p-2.5 space-y-1" :style="{ borderColor: 'var(--vc-border)' }" :disabled="savingPolicy">
            <legend class="font-medium">{{ t('security.permissionMode') }}</legend>
            <button v-for="mode in approvalModes" :key="mode.value" type="button"
              class="vc-hover w-full flex gap-2 items-start text-left rounded p-1.5 cursor-pointer"
              :aria-pressed="activeMode === mode.value" @click="changeMode(mode.value)">
              <span aria-hidden="true" class="w-3">{{ activeMode === mode.value ? '✓' : '' }}</span>
              <span>{{ mode.label }}<small class="block opacity-75">{{ mode.desc }}</small></span>
            </button>
          </fieldset>

          <label class="block space-y-1">
            <span class="font-medium">{{ t('security.denyPatternsLabel') }}</span>
            <textarea
              v-model="denyPatternsText"
              rows="3"
              class="w-full p-2 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              :placeholder="t('security.denyPatternsPlaceholder')"
            />
          </label>

          <label class="block space-y-1">
            <span class="font-medium">{{ t('security.askPatternsLabel') }}</span>
            <textarea
              v-model="askPatternsText"
              rows="3"
              class="w-full p-2 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              :placeholder="t('security.askPatternsPlaceholder')"
            />
          </label>

          <label class="block space-y-1">
            <span class="font-medium">{{ t('security.sensitiveFilesLabel') }}</span>
            <textarea
              v-model="sensitiveFilesText"
              rows="4"
              class="w-full p-2 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
            />
          </label>

          <!-- REQ-16: Persistent Command Prefix Allowlist -->
          <label class="block space-y-1">
            <span class="font-medium">{{ t('security.allowPrefixesLabel') }}</span>
            <textarea
              v-model="allowedPrefixesText"
              rows="3"
              class="w-full p-2 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              :placeholder="t('security.allowPrefixesPlaceholder')"
            />
          </label>

          <!-- REQ-16: Custom Tool Hooks -->
          <div
            class="rounded-md border p-2.5 space-y-2"
            :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="font-medium">{{ t('security.hooksTitle') }}</span>
              <button
                type="button"
                class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10.5px] vc-hover cursor-pointer"
                :style="{ borderColor: 'var(--vc-border)' }"
                @click="addHookRow"
              >
                <Plus class="w-3 h-3" />
                <span>{{ t('security.hookAdd') }}</span>
              </button>
            </div>
            <p class="opacity-75 text-[11px] leading-relaxed">{{ t('security.hooksDesc') }}</p>
            <div v-if="hooksDraft.length === 0" class="text-[11px] opacity-60">
              {{ t('security.hooksEmpty') }}
            </div>
            <div
              v-for="(hook, idx) in hooksDraft"
              :key="hook.id"
              class="rounded border p-2 space-y-1.5"
              :style="{ borderColor: 'var(--vc-border-subtle)', backgroundColor: 'var(--vc-bg)' }"
            >
              <div class="flex items-center gap-1.5">
                <input v-model="hook.enabled" type="checkbox" class="cursor-pointer" />
                <select
                  v-model="hook.event"
                  class="px-1.5 py-1 rounded border text-[11px] outline-none"
                  :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
                >
                  <option value="beforeToolCall">beforeToolCall</option>
                  <option value="afterToolCall">afterToolCall</option>
                </select>
                <input
                  v-model="hook.toolMatcher"
                  type="text"
                  class="flex-1 min-w-0 px-1.5 py-1 rounded border font-mono text-[11px] outline-none"
                  :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
                  :placeholder="t('security.hookMatcherPlaceholder')"
                />
                <button
                  type="button"
                  class="p-1 rounded vc-hover cursor-pointer opacity-70 hover:opacity-100"
                  @click="removeHookRow(idx)"
                >
                  <Trash2 class="w-3 h-3" :style="{ color: 'var(--vc-danger)' }" />
                </button>
              </div>
              <button type="button" class="vc-hover text-[10px] px-1"
                @click="visibleHook = visibleHook === hook.id ? null : hook.id">
                {{ visibleHook === hook.id ? t('security.hideHook') : t('security.showHook') }}
              </button>
              <input
                v-model="hook.command"
                autocomplete="off"
                :type="visibleHook === hook.id ? 'text' : 'password'"
                class="w-full px-1.5 py-1 rounded border font-mono text-[11px] outline-none"
                :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
                :placeholder="t('security.hookCmdPlaceholder')"
              />
            </div>
          </div>

          <!-- REQ-16: Experimental OS-level Command Sandbox -->
          <div
            class="rounded-md border p-2.5 space-y-2"
            :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
          >
            <div class="font-medium">{{ t('security.sandboxTitle') }}</div>
            <p class="opacity-75 text-[11px] leading-relaxed">{{ t('security.sandboxDesc') }}</p>
            <label class="flex items-center gap-2 cursor-pointer">
              <input v-model="sandboxEnabled" type="checkbox" class="cursor-pointer" />
              <span>{{ t('security.sandboxEnable') }}</span>
            </label>
            <label v-if="sandboxEnabled" class="flex items-center gap-2 cursor-pointer pl-4">
              <input v-model="sandboxAllowNetwork" type="checkbox" class="cursor-pointer" />
              <span>{{ t('security.sandboxAllowNetwork') }}</span>
            </label>
          </div>

          <!-- REQ-17: Built-in WebSearch & WebFetch Toggle -->
          <div
            class="rounded-md border p-2.5 space-y-1.5"
            :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
          >
            <div class="font-medium">{{ t('security.webToolsTitle') }}</div>
            <p class="opacity-75 text-[11px] leading-relaxed">{{ t('security.webToolsDesc') }}</p>
            <label class="flex items-center gap-2 cursor-pointer">
              <input v-model="enableWebTools" type="checkbox" class="cursor-pointer" />
              <span>{{ t('security.webToolsEnable') }}</span>
            </label>
          </div>

          <button
            type="button"
            class="w-full py-1.5 rounded-md font-medium cursor-pointer flex items-center justify-center gap-1.5 transition-opacity hover:opacity-90"
            :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
            :disabled="savingPolicy"
            @click="savePolicy"
          >
            <Check v-if="policySavedToast" class="w-3.5 h-3.5" />
            <span>{{ policySavedToast ? t('security.btnSaved') : t('security.btnSave') }}</span>
          </button>
        </div>
      </template>

      <!-- Memory Tab (REQ-13 /memory) -->
      <template v-else-if="activeTab === 'memory'">
        <MemoryPanel
          :state="memoryState ?? { items: [], sessionExcluded: [] }"
          @updated="(s) => emit('memoryUpdated', s)"
        />
      </template>

      <!-- MCP Tab (REQ-15) -->
      <template v-else-if="activeTab === 'mcp'">
        <McpPanel
          :state="mcpState ?? { servers: [], globalConfigPath: '' }"
          @updated="(s) => emit('mcpUpdated', s)"
        />
      </template>
    </div>
  </div>
</template>
