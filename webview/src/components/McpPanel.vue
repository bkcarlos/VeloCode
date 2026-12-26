<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import {
  ChevronDown,
  ChevronRight,
  FileJson,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-vue-next';
import type {
  McpScope,
  McpServerConfigInput,
  McpServerState,
  McpState,
  McpTransportType,
} from '@shared/types';
import { rpc } from '../bridge/vscodeApi';
import { useI18n } from '../i18n';

const { t } = useI18n();

const props = defineProps<{
  state: McpState;
}>();

const emit = defineEmits<{
  updated: [state: McpState];
}>();

const expanded = reactive<Record<string, boolean>>({});
const detailTab = reactive<Record<string, 'tools' | 'resources' | 'prompts' | 'logs'>>({});
const busyKey = ref<string | null>(null);
const error = ref<string | null>(null);

const showForm = ref(false);
const editing = ref<{ name: string; scope: McpScope } | null>(null);
const form = reactive<{
  name: string;
  scope: McpScope;
  type: McpTransportType;
  command: string;
  argsText: string;
  envText: string;
  cwd: string;
  url: string;
  headersText: string;
}>({
  name: '',
  scope: 'workspace',
  type: 'stdio',
  command: '',
  argsText: '',
  envText: '',
  cwd: '',
  url: '',
  headersText: '',
});

const connectedCount = computed(() => props.state.servers.filter((s) => s.status === 'connected').length);

function key(s: McpServerState): string {
  return `${s.scope}:${s.name}`;
}

async function run(k: string | null, fn: () => Promise<McpState>): Promise<boolean> {
  busyKey.value = k;
  error.value = null;
  try {
    emit('updated', await fn());
    return true;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
    return false;
  } finally {
    busyKey.value = null;
  }
}

function statusColor(s: McpServerState): string {
  switch (s.status) {
    case 'connected':
      return 'var(--vc-success)';
    case 'connecting':
      return 'var(--vc-brand)';
    case 'error':
      return 'var(--vc-danger)';
    default:
      return 'var(--vc-fg-faint)';
  }
}

function statusLabel(s: McpServerState): string {
  return t(`mcp.status.${s.status}` as 'mcp.status.connected');
}

function parseKv(text: string, sep: '=' | ':'): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(sep);
    if (idx <= 0) continue;
    out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function kvText(rec: Record<string, string> | undefined, sep: string): string {
  return rec ? Object.entries(rec).map(([k, v]) => `${k}${sep}${v}`).join('\n') : '';
}

function resetForm(): void {
  Object.assign(form, {
    name: '',
    scope: props.state.workspaceConfigPath ? 'workspace' : 'global',
    type: 'stdio',
    command: '',
    argsText: '',
    envText: '',
    cwd: '',
    url: '',
    headersText: '',
  });
}

function startAdd(): void {
  editing.value = null;
  resetForm();
  showForm.value = true;
}

async function startEdit(s: McpServerState): Promise<void> {
  error.value = null;
  try {
    const res = await rpc('mcp:getServerConfig', { name: s.name, scope: s.scope });
    const cfg = res.server;
    if (!cfg) return;
    editing.value = { name: s.name, scope: s.scope };
    Object.assign(form, {
      name: cfg.name,
      scope: s.scope,
      type: cfg.type ?? 'stdio',
      command: cfg.command ?? '',
      argsText: (cfg.args ?? []).join('\n'),
      envText: kvText(cfg.env, '='),
      cwd: cfg.cwd ?? '',
      url: cfg.url ?? '',
      headersText: kvText(cfg.headers, ': '),
    });
    showForm.value = true;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

async function saveForm(): Promise<void> {
  const server: McpServerConfigInput = {
    name: form.name.trim(),
    type: form.type,
    command: form.type === 'stdio' ? form.command.trim() : undefined,
    args:
      form.type === 'stdio'
        ? form.argsText
            .split('\n')
            .map((a) => a.trim())
            .filter(Boolean)
        : undefined,
    env: form.type === 'stdio' ? parseKv(form.envText, '=') : undefined,
    cwd: form.type === 'stdio' && form.cwd.trim() ? form.cwd.trim() : undefined,
    url: form.type !== 'stdio' ? form.url.trim() : undefined,
    headers: form.type !== 'stdio' ? parseKv(form.headersText, ':') : undefined,
  };
  const ok = await run('form', () =>
    rpc('mcp:saveServer', {
      scope: editing.value?.scope ?? form.scope,
      originalName: editing.value?.name,
      server,
    }),
  );
  if (ok) showForm.value = false;
}

function toggleServer(s: McpServerState): void {
  void run(key(s), () => rpc('mcp:toggleServer', { name: s.name, scope: s.scope, enabled: !s.enabled }));
}

function reconnect(s: McpServerState): void {
  void run(key(s), () => rpc('mcp:reconnect', { name: s.name, scope: s.scope }));
}

function removeServer(s: McpServerState): void {
  void run(key(s), () => rpc('mcp:deleteServer', { name: s.name, scope: s.scope }));
}

function toggleTool(s: McpServerState, tool: string, enabled: boolean): void {
  void run(key(s), () => rpc('mcp:toggleTool', { name: s.name, scope: s.scope, tool, enabled }));
}

function setAutoApprove(s: McpServerState, tool: string | undefined, autoApprove: boolean): void {
  void run(key(s), () => rpc('mcp:setAutoApprove', { name: s.name, scope: s.scope, tool, autoApprove }));
}

async function openConfig(scope: McpScope): Promise<void> {
  error.value = null;
  try {
    await rpc('mcp:openConfig', { scope });
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

const inputStyle = { backgroundColor: 'var(--vc-bg-input)', borderColor: 'var(--vc-border)' };
</script>

<template>
  <div class="space-y-3 text-xs" data-testid="mcp-panel">
    <div class="flex items-center justify-between gap-2">
      <div class="text-[11px]" :style="{ color: 'var(--vc-fg-muted)' }">
        {{ t('mcp.summary', { connected: connectedCount, total: state.servers.length }) }}
      </div>
      <button
        type="button"
        class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium cursor-pointer"
        :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
        data-testid="mcp-add"
        @click="startAdd"
      >
        <Plus class="w-3 h-3" />
        <span>{{ t('mcp.addServer') }}</span>
      </button>
    </div>

    <div class="flex flex-wrap gap-2 text-[10.5px]">
      <button type="button" class="inline-flex items-center gap-1 cursor-pointer hover:underline" :style="{ color: 'var(--vc-link)' }" @click="openConfig('global')">
        <FileJson class="w-3 h-3" />
        {{ t('mcp.openGlobalConfig') }}
      </button>
      <button
        v-if="state.workspaceConfigPath"
        type="button"
        class="inline-flex items-center gap-1 cursor-pointer hover:underline"
        :style="{ color: 'var(--vc-link)' }"
        @click="openConfig('workspace')"
      >
        <FileJson class="w-3 h-3" />
        {{ t('mcp.openWorkspaceConfig') }}
      </button>
    </div>

    <div v-if="error" class="px-2 py-1 rounded text-[11px] whitespace-pre-wrap" :style="{ backgroundColor: 'var(--vc-danger-soft)', color: 'var(--vc-danger)' }">
      {{ error }}
    </div>

    <!-- Add / Edit form -->
    <div v-if="showForm" class="rounded-lg border p-2.5 space-y-2" :style="{ borderColor: 'var(--vc-brand-border)' }">
      <div class="font-medium">{{ editing ? t('mcp.editServer') : t('mcp.addServer') }}</div>
      <div class="grid grid-cols-2 gap-2">
        <label class="space-y-0.5">
          <span class="text-[10.5px] opacity-80">{{ t('mcp.fieldName') }}</span>
          <input v-model="form.name" class="w-full px-1.5 py-1 rounded border outline-none" :style="inputStyle" placeholder="github" />
        </label>
        <label class="space-y-0.5">
          <span class="text-[10.5px] opacity-80">{{ t('mcp.fieldScope') }}</span>
          <select v-model="form.scope" :disabled="Boolean(editing)" class="w-full px-1 py-1 rounded border outline-none" :style="inputStyle">
            <option value="workspace" :disabled="!state.workspaceConfigPath">{{ t('mcp.scopeWorkspace') }}</option>
            <option value="global">{{ t('mcp.scopeGlobal') }}</option>
          </select>
        </label>
      </div>
      <label class="block space-y-0.5">
        <span class="text-[10.5px] opacity-80">{{ t('mcp.fieldTransport') }}</span>
        <select v-model="form.type" class="w-full px-1 py-1 rounded border outline-none" :style="inputStyle">
          <option value="stdio">stdio</option>
          <option value="http">Streamable HTTP</option>
          <option value="sse">SSE</option>
        </select>
      </label>
      <template v-if="form.type === 'stdio'">
        <label class="block space-y-0.5">
          <span class="text-[10.5px] opacity-80">{{ t('mcp.fieldCommand') }}</span>
          <input v-model="form.command" class="w-full px-1.5 py-1 rounded border outline-none font-mono" :style="inputStyle" placeholder="npx" />
        </label>
        <label class="block space-y-0.5">
          <span class="text-[10.5px] opacity-80">{{ t('mcp.fieldArgs') }}</span>
          <textarea v-model="form.argsText" rows="2" class="w-full px-1.5 py-1 rounded border outline-none font-mono resize-y" :style="inputStyle" placeholder="-y&#10;@modelcontextprotocol/server-github" />
        </label>
        <label class="block space-y-0.5">
          <span class="text-[10.5px] opacity-80">{{ t('mcp.fieldEnv') }}</span>
          <textarea v-model="form.envText" rows="2" class="w-full px-1.5 py-1 rounded border outline-none font-mono resize-y" :style="inputStyle" placeholder="GITHUB_TOKEN=..." />
        </label>
        <label class="block space-y-0.5">
          <span class="text-[10.5px] opacity-80">{{ t('mcp.fieldCwd') }}</span>
          <input v-model="form.cwd" class="w-full px-1.5 py-1 rounded border outline-none font-mono" :style="inputStyle" />
        </label>
      </template>
      <template v-else>
        <label class="block space-y-0.5">
          <span class="text-[10.5px] opacity-80">URL</span>
          <input v-model="form.url" class="w-full px-1.5 py-1 rounded border outline-none font-mono" :style="inputStyle" placeholder="https://example.com/mcp" />
        </label>
        <label class="block space-y-0.5">
          <span class="text-[10.5px] opacity-80">{{ t('mcp.fieldHeaders') }}</span>
          <textarea v-model="form.headersText" rows="2" class="w-full px-1.5 py-1 rounded border outline-none font-mono resize-y" :style="inputStyle" placeholder="Authorization: Bearer ..." />
        </label>
      </template>
      <div class="text-[10px]" :style="{ color: 'var(--vc-fg-faint)' }">{{ t('mcp.secretsHint') }}</div>
      <div class="flex justify-end gap-1.5">
        <button type="button" class="px-2 py-1 rounded border vc-hover cursor-pointer" :style="{ borderColor: 'var(--vc-border)' }" @click="showForm = false">
          {{ t('mcp.cancel') }}
        </button>
        <button
          type="button"
          class="inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-medium cursor-pointer disabled:opacity-40"
          :style="{ backgroundColor: 'var(--vc-brand)', color: '#ffffff' }"
          :disabled="busyKey === 'form' || !form.name.trim()"
          @click="saveForm"
        >
          <Loader2 v-if="busyKey === 'form'" class="w-3 h-3 animate-spin" />
          <span>{{ t('mcp.save') }}</span>
        </button>
      </div>
    </div>

    <div v-if="state.servers.length === 0 && !showForm" class="text-[11px] px-1 leading-relaxed" :style="{ color: 'var(--vc-fg-faint)' }">
      {{ t('mcp.empty') }}
    </div>

    <!-- Server cards -->
    <div
      v-for="s in state.servers"
      :key="key(s)"
      class="rounded-lg border overflow-hidden"
      :style="{ borderColor: 'var(--vc-border)', opacity: s.enabled ? 1 : 0.7 }"
      data-testid="mcp-server"
    >
      <div class="flex items-center gap-2 px-2 py-1.5" :style="{ backgroundColor: 'var(--vc-bg-subtle)' }">
        <button type="button" class="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer" @click="expanded[key(s)] = !expanded[key(s)]">
          <component :is="expanded[key(s)] ? ChevronDown : ChevronRight" class="w-3 h-3 shrink-0 opacity-60" />
          <span
            class="w-2 h-2 rounded-full shrink-0"
            :class="{ 'vc-dot-running': s.status === 'connecting' }"
            :style="{ backgroundColor: statusColor(s) }"
            :title="statusLabel(s)"
          />
          <span class="font-medium truncate">{{ s.name }}</span>
          <span class="px-1 rounded text-[9.5px] border shrink-0" :style="{ borderColor: 'var(--vc-border)', color: 'var(--vc-fg-muted)' }">
            {{ s.scope === 'global' ? t('mcp.scopeGlobal') : t('mcp.scopeWorkspace') }}
          </span>
          <span class="text-[10px] font-mono shrink-0" :style="{ color: 'var(--vc-fg-faint)' }">{{ s.transport }}</span>
          <span class="text-[10px] truncate" :style="{ color: statusColor(s) }">
            {{ statusLabel(s) }}{{ s.status === 'connected' ? ` · ${t('mcp.toolsCount', { count: s.tools.length })}` : '' }}
          </span>
        </button>
        <Loader2 v-if="busyKey === key(s)" class="w-3 h-3 animate-spin shrink-0" />
        <label class="relative inline-flex items-center cursor-pointer shrink-0" :title="s.enabled ? t('mcp.disable') : t('mcp.enable')">
          <input type="checkbox" class="sr-only peer" :checked="s.enabled" @change="toggleServer(s)" />
          <span
            class="w-7 h-4 rounded-full transition-colors"
            :style="{ backgroundColor: s.enabled ? 'var(--vc-brand)' : 'var(--vc-border)' }"
          />
          <span
            class="absolute top-0.5 w-3 h-3 rounded-full bg-white transition-all"
            :style="{ left: s.enabled ? '14px' : '2px' }"
          />
        </label>
        <button type="button" class="p-1 rounded vc-hover cursor-pointer" :title="t('mcp.reconnect')" :disabled="!s.enabled" @click="reconnect(s)">
          <RefreshCw class="w-3 h-3" />
        </button>
        <button type="button" class="p-1 rounded vc-hover cursor-pointer" :title="t('mcp.editServer')" @click="startEdit(s)">
          <Pencil class="w-3 h-3" />
        </button>
        <button type="button" class="p-1 rounded vc-hover cursor-pointer" :title="t('common.delete')" @click="removeServer(s)">
          <Trash2 class="w-3 h-3" />
        </button>
      </div>

      <div v-if="s.error" class="px-2 py-1 text-[10.5px] font-mono break-words" :style="{ color: 'var(--vc-danger)', backgroundColor: 'var(--vc-danger-soft)' }">
        {{ s.error }}
      </div>

      <div v-if="expanded[key(s)]" class="px-2 py-1.5 space-y-1.5">
        <div class="text-[10px] font-mono break-all" :style="{ color: 'var(--vc-fg-faint)' }">
          {{ s.transport === 'stdio' ? [s.command, ...(s.args ?? [])].join(' ') : s.url }}
          <span v-if="s.serverVersion"> · {{ s.serverVersion }}</span>
        </div>
        <div class="flex gap-1 border-b" :style="{ borderColor: 'var(--vc-border-subtle)' }">
          <button
            v-for="tab in (['tools', 'resources', 'prompts', 'logs'] as const)"
            :key="tab"
            type="button"
            class="px-1.5 py-0.5 text-[10.5px] border-b-2 cursor-pointer"
            :style="(detailTab[key(s)] ?? 'tools') === tab ? { borderColor: 'var(--vc-brand)', color: 'var(--vc-fg)' } : { borderColor: 'transparent', color: 'var(--vc-fg-muted)' }"
            @click="detailTab[key(s)] = tab"
          >
            {{ t(`mcp.tab.${tab}` as 'mcp.tab.tools') }}
            <span v-if="tab === 'tools'">({{ s.tools.length }})</span>
            <span v-else-if="tab === 'resources'">({{ s.resources.length }})</span>
            <span v-else-if="tab === 'prompts'">({{ s.prompts.length }})</span>
          </button>
        </div>

        <template v-if="(detailTab[key(s)] ?? 'tools') === 'tools'">
          <label v-if="s.tools.length > 0" class="flex items-center gap-1.5 text-[10.5px] cursor-pointer">
            <input type="checkbox" :checked="s.autoApproveAll" @change="setAutoApprove(s, undefined, !s.autoApproveAll)" />
            <span>{{ t('mcp.autoApproveAll') }}</span>
          </label>
          <div v-if="s.tools.length === 0" class="text-[10.5px]" :style="{ color: 'var(--vc-fg-faint)' }">{{ t('mcp.noTools') }}</div>
          <div v-for="tool in s.tools" :key="tool.name" class="flex items-start gap-1.5 py-0.5" data-testid="mcp-tool">
            <input type="checkbox" class="mt-0.5 cursor-pointer" :checked="tool.enabled" :title="t('mcp.toolEnabledTitle')" @change="toggleTool(s, tool.name, !tool.enabled)" />
            <div class="min-w-0 flex-1" :style="{ opacity: tool.enabled ? 1 : 0.5 }">
              <div class="flex items-center gap-1">
                <span class="font-mono text-[11px] truncate">{{ tool.name }}</span>
                <span v-if="tool.readOnly" class="px-1 rounded text-[9px]" :style="{ backgroundColor: 'var(--vc-bg-subtle)', color: 'var(--vc-fg-muted)' }">{{ t('mcp.readOnly') }}</span>
              </div>
              <div v-if="tool.description" class="text-[10.5px] line-clamp-2" :style="{ color: 'var(--vc-fg-muted)' }">{{ tool.description }}</div>
            </div>
            <label class="flex items-center gap-1 text-[10px] shrink-0 cursor-pointer" :title="t('mcp.autoApproveTitle')">
              <input
                type="checkbox"
                :checked="tool.autoApprove || s.autoApproveAll"
                :disabled="s.autoApproveAll"
                @change="setAutoApprove(s, tool.name, !tool.autoApprove)"
              />
              <span>{{ t('mcp.autoApprove') }}</span>
            </label>
          </div>
        </template>
        <template v-else-if="detailTab[key(s)] === 'resources'">
          <div v-if="s.resources.length === 0" class="text-[10.5px]" :style="{ color: 'var(--vc-fg-faint)' }">{{ t('mcp.none') }}</div>
          <div v-for="r in s.resources" :key="r.uri" class="py-0.5">
            <div class="font-mono text-[10.5px] truncate">{{ r.name || r.uri }}</div>
            <div class="text-[10px] truncate" :style="{ color: 'var(--vc-fg-faint)' }">{{ r.description || r.uri }}</div>
          </div>
        </template>
        <template v-else-if="detailTab[key(s)] === 'prompts'">
          <div v-if="s.prompts.length === 0" class="text-[10.5px]" :style="{ color: 'var(--vc-fg-faint)' }">{{ t('mcp.none') }}</div>
          <div v-for="p in s.prompts" :key="p.name" class="py-0.5">
            <div class="font-mono text-[10.5px]">{{ p.name }}</div>
            <div v-if="p.description" class="text-[10px]" :style="{ color: 'var(--vc-fg-faint)' }">{{ p.description }}</div>
          </div>
        </template>
        <pre
          v-else
          class="max-h-48 overflow-auto p-1.5 rounded font-mono text-[10px] whitespace-pre-wrap"
          :style="{ backgroundColor: 'var(--vc-code-bg)', color: 'var(--vc-fg-muted)' }"
        >{{ s.logs.length > 0 ? s.logs.join('\n') : t('mcp.noLogs') }}</pre>
      </div>
    </div>
  </div>
</template>
