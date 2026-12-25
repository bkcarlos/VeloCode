<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import {
  Check,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  X,
  Zap,
} from 'lucide-vue-next';
import type {
  ModelProfilePublic,
  ProtocolType,
  SaveProfileInput,
  SecurityPolicyConfig,
} from '@shared/types';
import { rpc } from '../bridge/vscodeApi';

const props = defineProps<{
  open: boolean;
  profiles: ModelProfilePublic[];
  activeProfileId: string | null;
  securityPolicy: SecurityPolicyConfig;
}>();

const emit = defineEmits<{
  close: [];
  profilesUpdated: [profiles: ModelProfilePublic[], activeProfileId: string | null];
  policyUpdated: [policy: SecurityPolicyConfig];
}>();

const activeTab = ref<'profiles' | 'security'>('profiles');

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
  form.name = 'API 配置';
  form.protocol = 'anthropic';
  form.baseUrl = 'https://api.anthropic.com';
  form.modelId = '';
  form.smallFastModelId = '';
  form.apiKey = '';
  testResult.value = null;
  saveFeedback.value = null;
}

watch(
  () => form.protocol,
  (nextProto, prevProto) => {
    if (nextProto === prevProto) return;
    const defaultUrls = new Set([
      '',
      'https://api.anthropic.com',
      'https://api.openai.com/v1',
      'https://generativelanguage.googleapis.com/v1beta',
    ]);
    if (!defaultUrls.has(form.baseUrl.trim())) {
      return;
    }
    if (nextProto === 'openai-chat' || nextProto === 'openai-responses') {
      form.baseUrl = 'https://api.openai.com/v1';
    } else if (nextProto === 'google-gemini') {
      form.baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
    } else if (nextProto === 'anthropic') {
      form.baseUrl = 'https://api.anthropic.com';
    }
  },
);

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

async function saveProfile(): Promise<void> {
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
      apiKey: form.apiKey || undefined,
    };
    const res = await rpc('profile:save', payload, 15000);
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

    if (saved && saved.hasApiKey) {
      saveFeedback.value = { ok: true, text: '配置已保存，正在拉取模型列表…' };
      fetchingModelsId.value = saved.id;
      try {
        const fetched = await rpc('profile:fetchModels', { id: saved.id }, 20000);
        emit('profilesUpdated', fetched.profiles, fetched.activeProfileId);
        const updatedSaved = fetched.profiles.find((p) => p.id === saved.id);
        if (hadEmptyModel && fetched.ok && fetched.models.length > 0 && updatedSaved) {
          const preferred =
            fetched.models.find((m) => m.id.toLowerCase().includes('sonnet')) ?? fetched.models[0];
          const selected = await rpc('profile:selectModel', {
            profileId: saved.id,
            modelId: preferred.id,
          });
          emit('profilesUpdated', selected.profiles, selected.activeProfileId);
          form.modelId = selected.modelId;
        }
        saveFeedback.value = fetched.ok
          ? { ok: true, text: `已保存并自动获取到 ${fetched.models.length} 个可用模型` }
          : { ok: false, text: `配置已保存，但拉取模型列表失败：${fetched.message}` };
      } catch (err) {
        saveFeedback.value = {
          ok: false,
          text: `配置已保存，但拉取模型列表超时/异常：${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        fetchingModelsId.value = null;
      }
    } else {
      saveFeedback.value = { ok: true, text: '配置已保存' };
    }
  } catch (err) {
    saveFeedback.value = {
      ok: false,
      text: `保存失败：${err instanceof Error ? err.message : String(err)}`,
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
    emit('profilesUpdated', res.profiles, res.activeProfileId);
    testResult.value = {
      id,
      ok: res.ok,
      message: res.ok ? `已拉取 ${res.models.length} 个可用模型` : res.message,
    };
  } catch (err) {
    testResult.value = {
      id,
      ok: false,
      message: `拉取模型失败：${err instanceof Error ? err.message : String(err)}`,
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
      message: `测试异常：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    testingId.value = null;
  }
}

// Security Policy form state
const denyPatternsText = ref('');
const askPatternsText = ref('');
const sensitiveFilesText = ref('');
const savingPolicy = ref(false);
const policySavedToast = ref(false);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      denyPatternsText.value = props.securityPolicy.customDenyPatterns.join('\n');
      askPatternsText.value = props.securityPolicy.customAskPatterns.join('\n');
      sensitiveFilesText.value = props.securityPolicy.sensitiveFilePatterns.join('\n');
      if (props.profiles.length > 0 && !editingId.value) {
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
        <span>VeloCode 设置</span>
      </div>
      <button type="button" class="p-1 rounded-md vc-hover cursor-pointer" @click="emit('close')">
        <X class="w-4 h-4" />
      </button>
    </div>

    <!-- Tabs -->
    <div class="flex border-b px-2 pt-1 gap-1 shrink-0" :style="{ borderColor: 'var(--vc-border)' }">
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
        <span>模型与 API</span>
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
        <span>免弹窗审批规则</span>
      </button>
    </div>

    <!-- Body -->
    <div class="flex-1 overflow-y-auto p-3 space-y-4">
      <!-- Profiles Tab -->
      <template v-if="activeTab === 'profiles'">
        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <span class="text-xs font-medium opacity-80">已保存配置（Key 存于 SecretStorage）</span>
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] border vc-hover cursor-pointer"
              :style="{ borderColor: 'var(--vc-border)' }"
              @click="startCreateProfile"
            >
              <Plus class="w-3 h-3" />
              <span>新增</span>
            </button>
          </div>

          <div v-if="profiles.length === 0" class="text-xs opacity-60 py-2">
            暂无配置，请在下方添加你的第一个 API 配置（原生支持 Anthropic / OpenAI / Gemini）。
          </div>

          <div
            v-for="p in profiles"
            :key="p.id"
            class="rounded-lg border p-2.5 text-xs space-y-1.5 cursor-pointer"
            :style="{
              borderColor: p.id === activeProfileId ? 'var(--vc-brand-border)' : 'var(--vc-border)',
              backgroundColor: 'var(--vc-bg-elevated)',
            }"
            @click="editProfile(p)"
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
                    当前
                  </span>
                </div>
                <div class="text-[11px] opacity-65 font-mono truncate">
                  {{ p.modelId }} · {{ p.baseUrl }}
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
                  启用
                </button>
                <button
                  type="button"
                  class="p-1 rounded vc-hover cursor-pointer"
                  title="拉取可用模型列表"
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
                  title="测试连通性"
                  :disabled="testingId === p.id"
                  @click.stop="testProfile(p.id)"
                >
                  <Loader2 v-if="testingId === p.id" class="w-3.5 h-3.5 animate-spin" />
                  <Zap v-else class="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  class="p-1 rounded vc-hover cursor-pointer"
                  title="删除配置"
                  @click.stop="deleteProfile(p.id)"
                >
                  <Trash2 class="w-3.5 h-3.5" :style="{ color: 'var(--vc-danger)' }" />
                </button>
              </div>
            </div>

            <div class="text-[10px] opacity-60 flex items-center justify-between">
              <span>
                协议: {{ p.protocol }}
                <template v-if="p.availableModels?.length">
                  · {{ p.availableModels.length }} 个模型
                </template>
              </span>
              <span>Key: {{ p.hasApiKey ? p.maskedApiKey : '未设置' }}</span>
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
          @submit.prevent="saveProfile"
        >
          <div class="font-medium">{{ editingId ? '编辑配置' : '新建配置' }}</div>

          <label class="block space-y-1">
            <span class="opacity-75">配置名称</span>
            <input
              v-model="form.name"
              type="text"
              required
              class="w-full px-2 py-1.5 rounded border outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              placeholder="例如：公司 Claude 网关"
            />
          </label>

          <label class="block space-y-1">
            <span class="opacity-75">协议类型（Pi Agent 原生直连，无协议转译）</span>
            <select
              v-model="form.protocol"
              class="w-full px-2 py-1.5 rounded border outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
            >
              <option value="anthropic">Anthropic 协议（/v1/messages · 原生支持）</option>
              <option value="openai-chat">OpenAI Chat Completions（/v1/chat/completions · 原生支持）</option>
              <option value="openai-responses">OpenAI Responses（/v1/responses · 原生支持）</option>
              <option value="google-gemini">Google Gemini（/v1beta · 原生支持）</option>
              <option value="oauth-gemini">Gemini OAuth 登录（Phase 3 规划）</option>
              <option value="oauth-chatgpt">ChatGPT OAuth 登录（Phase 3 规划）</option>
            </select>
          </label>

          <label class="block space-y-1">
            <span class="opacity-75">Base URL</span>
            <input
              v-model="form.baseUrl"
              type="url"
              required
              class="w-full px-2 py-1.5 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              :placeholder="
                form.protocol === 'openai-chat' || form.protocol === 'openai-responses'
                  ? 'https://api.openai.com/v1 或兼容网关地址'
                  : form.protocol === 'google-gemini'
                    ? 'https://generativelanguage.googleapis.com/v1beta'
                    : 'https://api.anthropic.com'
              "
            />
          </label>

          <label class="block space-y-1">
            <span class="opacity-75">默认 Model ID（留空保存时自动从接口拉取）</span>
            <input
              v-model="form.modelId"
              type="text"
              list="velocode-fetched-models"
              class="w-full px-2 py-1.5 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              :placeholder="
                form.protocol === 'openai-chat' || form.protocol === 'openai-responses'
                  ? '留空自动获取，或输入如 gpt-4o / deepseek-chat'
                  : form.protocol === 'google-gemini'
                    ? '留空自动获取，或输入如 gemini-2.5-pro'
                    : '留空自动获取，或输入如 claude-sonnet-4-5'
              "
            />
            <datalist id="velocode-fetched-models">
              <option
                v-for="m in editingProfile?.availableModels ?? []"
                :key="m.id"
                :value="m.id"
              />
            </datalist>
          </label>

          <label class="block space-y-1">
            <span class="opacity-75">
              API Key {{ editingId ? '（留空保持已加密存储的 Key 不变）' : '' }}
            </span>
            <input
              v-model="form.apiKey"
              type="password"
              :required="!editingId"
              class="w-full px-2 py-1.5 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              placeholder="sk-..."
            />
          </label>

          <button
            type="submit"
            class="w-full py-1.5 rounded-md font-medium cursor-pointer flex items-center justify-center gap-1.5 transition-opacity hover:opacity-90"
            :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
            :disabled="savingProfile"
          >
            <Loader2 v-if="savingProfile" class="w-3.5 h-3.5 animate-spin" />
            <span>{{ editingId ? '更新配置并同步模型' : '保存并自动获取模型列表' }}</span>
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
      </template>

      <!-- Security Tab -->
      <template v-else>
        <div class="space-y-3 text-xs">
          <div
            class="rounded-md border p-2.5 space-y-1"
            :style="{ borderColor: 'var(--vc-border)', backgroundColor: 'var(--vc-bg-elevated)' }"
          >
            <div class="font-medium">beforeToolCall 编程式审批说明</div>
            <p class="opacity-75 text-[11px] leading-relaxed">
              常规工作区文件读写与测试命令静默放行；内置硬黑名单（如 <code>rm -rf /</code>、<code>curl | sh</code>）直接拦截并告知模型；
              高危命令（<code>git push --force</code>、<code>rm -rf</code>）与敏感文件修改在对话内弹出轻量确认卡片。
            </p>
          </div>

          <label class="block space-y-1">
            <span class="font-medium">自定义硬拦截 Shell 正则（每行一条，直接拒绝）</span>
            <textarea
              v-model="denyPatternsText"
              rows="3"
              class="w-full p-2 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              placeholder="例如：&#10;drop\s+database&#10;docker\s+system\s+prune"
            />
          </label>

          <label class="block space-y-1">
            <span class="font-medium">自定义需确认 Shell 正则（每行一条，弹内联确认卡）</span>
            <textarea
              v-model="askPatternsText"
              rows="3"
              class="w-full p-2 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
              placeholder="例如：&#10;git\s+push&#10;npm\s+install\s+-g"
            />
          </label>

          <label class="block space-y-1">
            <span class="font-medium">敏感文件 Glob 规则（每行一条，写入前需确认）</span>
            <textarea
              v-model="sensitiveFilesText"
              rows="4"
              class="w-full p-2 rounded border font-mono text-[11px] outline-none"
              :style="{ backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' }"
            />
          </label>

          <button
            type="button"
            class="w-full py-1.5 rounded-md font-medium cursor-pointer flex items-center justify-center gap-1.5 transition-opacity hover:opacity-90"
            :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
            :disabled="savingPolicy"
            @click="savePolicy"
          >
            <Check v-if="policySavedToast" class="w-3.5 h-3.5" />
            <span>{{ policySavedToast ? '已保存规则' : '保存安全策略' }}</span>
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
