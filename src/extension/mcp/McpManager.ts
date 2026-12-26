import { toolDataset } from '../../shared/visualization.js';
import type { AgentTool, AgentToolResult } from '@mariozechner/pi-agent-core';
import type { TSchema } from '@mariozechner/pi-ai';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type {
  McpConnectionStatus,
  McpScope,
  McpServerConfigInput,
  McpServerState,
  McpState,
  McpToolInfo,
} from '../../shared/types.js';
import { maskRecord, McpConfigStore, type ResolvedServerConfig } from './McpConfigStore.js';

const CONNECT_TIMEOUT_MS = 30_000;
const MAX_LOG_LINES = 200;
const MAX_RESULT_CHARS = 60_000;

interface RemoteTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; title?: string };
}

interface ServerRuntime {
  config: ResolvedServerConfig;
  status: McpConnectionStatus;
  error?: string;
  logs: string[];
  client?: Client;
  transport?: Transport;
  serverVersion?: string;
  tools: RemoteTool[];
  resources: Array<{ uri: string; name?: string; description?: string }>;
  prompts: Array<{ name: string; description?: string }>;
  generation: number;
}

export interface McpToolPolicy {
  server: string;
  tool: string;
  autoApprove: boolean;
  readOnly: boolean;
}

export type McpTransportFactory = (config: ResolvedServerConfig, onLog: (line: string) => void) => Transport;

function sanitizeName(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, '_');
}

export function agentToolNameFor(server: string, tool: string): string {
  const full = `mcp__${sanitizeName(server)}__${sanitizeName(tool)}`;
  return full.length <= 64 ? full : full.slice(0, 64);
}

function runtimeKey(name: string, scope: McpScope): string {
  return `${scope}:${name}`;
}

/**
 * REQ-15: MCP connection engine. Connects configured servers over stdio / SSE / Streamable HTTP,
 * tracks live status + logs, lists Tools / Resources / Prompts and bridges remote tools into
 * Pi Agent `AgentTool`s (`mcp__<server>__<tool>`), honoring per-tool enable and auto-approve settings.
 */
export class McpManager {
  private readonly runtimes = new Map<string, ServerRuntime>();
  private readonly listeners = new Set<(state: McpState) => void>();
  private configErrors: string[] = [];
  private started = false;
  private reloadChain: Promise<void> = Promise.resolve();

  constructor(
    readonly store: McpConfigStore,
    private readonly getWorkspaceRoot: () => string | undefined,
    private readonly clientVersion = '0.0.0',
    private readonly transportFactory?: McpTransportFactory,
  ) {}

  onDidChange(listener: (state: McpState) => void): { dispose: () => void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private emit(): void {
    const state = this.getState();
    for (const l of this.listeners) {
      try {
        l(state);
      } catch {
        // ignore
      }
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.reload();
  }

  /** Re-reads configuration and (re)connects changed servers; unchanged connected servers are kept. */
  reload(): Promise<void> {
    this.reloadChain = this.reloadChain.then(() => this.doReload()).catch(() => undefined);
    return this.reloadChain;
  }

  private async doReload(): Promise<void> {
    const { servers, errors } = await this.store.loadAll();
    this.configErrors = errors;
    const seen = new Set<string>();
    const connects: Promise<void>[] = [];

    for (const cfg of servers) {
      // Workspace entries override global entries with the same name
      if (cfg.scope === 'global' && servers.some((s) => s.scope === 'workspace' && s.name === cfg.name)) {
        continue;
      }
      const key = runtimeKey(cfg.name, cfg.scope);
      seen.add(key);
      const existing = this.runtimes.get(key);
      const connectionChanged =
        !existing || JSON.stringify(connectionShape(existing.config)) !== JSON.stringify(connectionShape(cfg));
      if (existing && !connectionChanged) {
        existing.config = cfg; // tool toggles / auto-approve only
        if (cfg.disabled && existing.status !== 'disabled') {
          await this.disconnect(existing, 'disabled');
        } else if (!cfg.disabled && existing.status === 'disabled') {
          connects.push(this.connect(existing));
        }
        continue;
      }
      if (existing) await this.disconnect(existing, 'disconnected');
      const runtime: ServerRuntime = existing ?? {
        config: cfg,
        status: 'disconnected',
        logs: [],
        tools: [],
        resources: [],
        prompts: [],
        generation: 0,
      };
      runtime.config = cfg;
      this.runtimes.set(key, runtime);
      if (cfg.disabled) {
        runtime.status = 'disabled';
      } else {
        connects.push(this.connect(runtime));
      }
    }

    for (const [key, runtime] of this.runtimes) {
      if (!seen.has(key)) {
        await this.disconnect(runtime, 'disconnected');
        this.runtimes.delete(key);
      }
    }
    this.emit();
    await Promise.all(connects);
  }

  private log(runtime: ServerRuntime, line: string): void {
    const stamp = new Date().toISOString().slice(11, 19);
    for (const l of line.split(/\r?\n/)) {
      if (!l.trim()) continue;
      runtime.logs.push(`[${stamp}] ${l}`);
    }
    if (runtime.logs.length > MAX_LOG_LINES) runtime.logs.splice(0, runtime.logs.length - MAX_LOG_LINES);
  }

  private createTransport(runtime: ServerRuntime): Transport {
    const cfg = runtime.config;
    if (this.transportFactory) return this.transportFactory(cfg, (l) => this.log(runtime, l));
    if (cfg.type === 'stdio') {
      const transport = new StdioClientTransport({
        command: cfg.command!,
        args: cfg.args ?? [],
        env: { ...getDefaultEnvironment(), ...(cfg.env ?? {}) },
        cwd: cfg.cwd || this.getWorkspaceRoot(),
        stderr: 'pipe',
      });
      transport.stderr?.on('data', (chunk: Buffer) => this.log(runtime, chunk.toString('utf8')));
      return transport;
    }
    const url = new URL(cfg.url!);
    const requestInit: RequestInit | undefined = cfg.headers ? { headers: cfg.headers } : undefined;
    return cfg.type === 'sse'
      ? new SSEClientTransport(url, { requestInit, eventSourceInit: cfg.headers ? ({ headers: cfg.headers } as never) : undefined })
      : new StreamableHTTPClientTransport(url, { requestInit });
  }

  private async connect(runtime: ServerRuntime): Promise<void> {
    const generation = ++runtime.generation;
    runtime.status = 'connecting';
    runtime.error = undefined;
    this.log(runtime, `Connecting (${runtime.config.type})…`);
    this.emit();

    let client: Client | undefined;
    try {
      const transport = this.createTransport(runtime);
      client = new Client({ name: 'velocode', version: this.clientVersion }, { capabilities: {} });
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Connection timed out after ${CONNECT_TIMEOUT_MS / 1000}s`)), CONNECT_TIMEOUT_MS).unref?.(),
      );
      await Promise.race([client.connect(transport), timeout]);
      if (generation !== runtime.generation) {
        await client.close().catch(() => undefined);
        return;
      }
      runtime.client = client;
      runtime.transport = transport;
      const info = client.getServerVersion();
      runtime.serverVersion = info ? `${info.name}@${info.version}` : undefined;

      client.onclose = () => {
        if (runtime.client === client && runtime.status === 'connected') {
          runtime.status = 'disconnected';
          this.log(runtime, 'Connection closed.');
          this.emit();
        }
      };
      client.onerror = (err) => {
        this.log(runtime, `Error: ${err.message}`);
      };
      try {
        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
          await this.refreshCatalog(runtime);
          this.emit();
        });
      } catch {
        // server may not support notifications
      }

      await this.refreshCatalog(runtime);
      runtime.status = 'connected';
      this.log(runtime, `Connected${runtime.serverVersion ? ` to ${runtime.serverVersion}` : ''} · ${runtime.tools.length} tool(s)`);
    } catch (err) {
      if (generation !== runtime.generation) return;
      runtime.status = 'error';
      runtime.error = err instanceof Error ? err.message : String(err);
      this.log(runtime, `Failed: ${runtime.error}`);
      await client?.close().catch(() => undefined);
      runtime.client = undefined;
    }
    this.emit();
  }

  private async refreshCatalog(runtime: ServerRuntime): Promise<void> {
    const client = runtime.client;
    if (!client) return;
    const caps = client.getServerCapabilities() ?? {};
    const tools: RemoteTool[] = [];
    if (caps.tools) {
      let cursor: string | undefined;
      do {
        const res = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...(res.tools as RemoteTool[]));
        cursor = res.nextCursor;
      } while (cursor && tools.length < 1000);
    }
    runtime.tools = tools;
    runtime.resources = [];
    runtime.prompts = [];
    if (caps.resources) {
      try {
        const res = await client.listResources();
        runtime.resources = res.resources.map((r) => ({ uri: r.uri, name: r.name, description: r.description }));
      } catch (err) {
        this.log(runtime, `listResources failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (caps.prompts) {
      try {
        const res = await client.listPrompts();
        runtime.prompts = res.prompts.map((p) => ({ name: p.name, description: p.description }));
      } catch (err) {
        this.log(runtime, `listPrompts failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async disconnect(runtime: ServerRuntime, status: McpConnectionStatus): Promise<void> {
    runtime.generation++;
    const client = runtime.client;
    runtime.client = undefined;
    runtime.transport = undefined;
    runtime.status = status;
    if (status === 'disabled') {
      runtime.tools = [];
      runtime.resources = [];
      runtime.prompts = [];
    }
    if (client) {
      try {
        await client.close();
      } catch {
        // ignore
      }
      this.log(runtime, status === 'disabled' ? 'Disabled.' : 'Disconnected.');
    }
  }

  async reconnect(name: string, scope: McpScope): Promise<void> {
    const runtime = this.runtimes.get(runtimeKey(name, scope));
    if (!runtime) {
      await this.reload();
      return;
    }
    await this.disconnect(runtime, 'disconnected');
    if (!runtime.config.disabled) await this.connect(runtime);
    this.emit();
  }

  private isAutoApproved(cfg: McpServerConfigInput, tool: RemoteTool): boolean {
    const list = cfg.autoApprove ?? [];
    return list.includes('*') || list.includes(tool.name);
  }

  private toolInfo(runtime: ServerRuntime, tool: RemoteTool): McpToolInfo {
    const readOnly = tool.annotations?.readOnlyHint === true;
    return {
      name: tool.name,
      agentToolName: agentToolNameFor(runtime.config.name, tool.name),
      description: tool.description,
      enabled: !(runtime.config.disabledTools ?? []).includes(tool.name),
      autoApprove: this.isAutoApproved(runtime.config, tool),
      readOnly,
    };
  }

  getState(): McpState {
    const servers: McpServerState[] = Array.from(this.runtimes.values())
      .map((r) => ({
        name: r.config.name,
        scope: r.config.scope,
        configPath: r.config.configPath,
        transport: r.config.type,
        command: r.config.command,
        args: r.config.args,
        cwd: r.config.cwd,
        url: r.config.url,
        env: maskRecord(r.config.env),
        headers: maskRecord(r.config.headers),
        enabled: !r.config.disabled,
        status: r.status,
        error: r.error,
        logs: [...r.logs],
        serverVersion: r.serverVersion,
        autoApproveAll: (r.config.autoApprove ?? []).includes('*'),
        tools: r.tools.map((t) => this.toolInfo(r, t)),
        resources: r.resources,
        prompts: r.prompts,
      }))
      .sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name));
    if (this.configErrors.length > 0 && servers.length === 0) {
      // Surface config parse errors even when no server could be loaded
    }
    return {
      servers,
      globalConfigPath: this.store.getGlobalPath(),
      workspaceConfigPath: this.store.getWorkspacePath(),
    };
  }

  getConfigErrors(): string[] {
    return [...this.configErrors];
  }

  /** Returns approval policy for a bridged MCP agent tool (undefined for non-MCP tools). */
  resolveToolPolicy(agentToolName: string): McpToolPolicy | undefined {
    if (!agentToolName.startsWith('mcp__')) return undefined;
    for (const runtime of this.runtimes.values()) {
      for (const tool of runtime.tools) {
        if (agentToolNameFor(runtime.config.name, tool.name) === agentToolName) {
          const info = this.toolInfo(runtime, tool);
          return { server: runtime.config.name, tool: tool.name, autoApprove: info.autoApprove, readOnly: info.readOnly };
        }
      }
    }
    return undefined;
  }

  /**
   * Bridges enabled tools of all connected servers into Pi Agent tools. Disabled tools are omitted
   * entirely so their definitions never consume model context tokens.
   */
  getAgentTools(): AgentTool<TSchema>[] {
    const out: AgentTool<TSchema>[] = [];
    const used = new Set<string>();
    for (const runtime of this.runtimes.values()) {
      if (runtime.status !== 'connected' || !runtime.client) continue;
      for (const tool of runtime.tools) {
        const info = this.toolInfo(runtime, tool);
        if (!info.enabled || used.has(info.agentToolName)) continue;
        used.add(info.agentToolName);
        const schema = (tool.inputSchema && typeof tool.inputSchema === 'object'
          ? { type: 'object', properties: {}, ...tool.inputSchema }
          : { type: 'object', properties: {} }) as unknown as TSchema;
        out.push({
          name: info.agentToolName,
          label: `${runtime.config.name} · ${tool.annotations?.title ?? tool.name}`,
          description: `[MCP server "${runtime.config.name}"] ${tool.description ?? tool.name}`.slice(0, 1024),
          parameters: schema,
          execute: async (_id, params, signal) => this.callTool(runtime, tool.name, params, signal),
        });
      }
    }
    return out;
  }

  private async callTool(
    runtime: ServerRuntime,
    toolName: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<Record<string, unknown>>> {
    const client = runtime.client;
    if (!client || runtime.status !== 'connected') {
      throw new Error(`MCP server "${runtime.config.name}" is not connected.`);
    }
    const result = await client.callTool(
      { name: toolName, arguments: (params ?? {}) as Record<string, unknown> },
      undefined,
      { signal },
    );
    const content: AgentToolResult<Record<string, unknown>>['content'] = [];
    const blocks = Array.isArray((result as { content?: unknown }).content)
      ? ((result as { content: Array<Record<string, unknown>> }).content)
      : [];
    let textBudget = MAX_RESULT_CHARS;
    for (const block of blocks) {
      if (block.type === 'text' && typeof block.text === 'string') {
        const text = block.text.length > textBudget ? `${block.text.slice(0, textBudget)}\n… [truncated]` : block.text;
        textBudget -= text.length;
        content.push({ type: 'text', text });
      } else if (block.type === 'image' && typeof block.data === 'string') {
        content.push({ type: 'image', data: block.data, mimeType: String(block.mimeType ?? 'image/png') });
      } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
        const res = block.resource as Record<string, unknown>;
        content.push({ type: 'text', text: typeof res.text === 'string' ? res.text : `[resource ${String(res.uri ?? '')}]` });
      } else if (block.type === 'resource_link') {
        content.push({ type: 'text', text: `[resource link] ${String(block.uri ?? '')} ${String(block.name ?? '')}`.trim() });
      }
    }
    const structured = (result as { structuredContent?: unknown }).structuredContent;
    if (content.length === 0 && structured !== undefined) {
      content.push({ type: 'text', text: JSON.stringify(structured, null, 2).slice(0, MAX_RESULT_CHARS) });
    }
    if (content.length === 0) content.push({ type: 'text', text: '(no content)' });
    if ((result as { isError?: boolean }).isError) {
      const msg = content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      throw new Error(msg || `MCP tool ${toolName} reported an error.`);
    }
    const dataset = toolDataset(structured) ?? toolDataset(content.find(c => c.type === 'text')?.text);
    return { content, details: { server: runtime.config.name, tool: toolName, dataset } };
  }

  // ---- configuration mutations (persisted, then hot-reloaded) ----

  async saveServer(scope: McpScope, server: McpServerConfigInput, originalName?: string): Promise<void> {
    await this.store.saveServer(scope, server, originalName);
    await this.reload();
  }

  async deleteServer(name: string, scope: McpScope): Promise<void> {
    await this.store.deleteServer(name, scope);
    await this.reload();
  }

  async setServerEnabled(name: string, scope: McpScope, enabled: boolean): Promise<void> {
    await this.store.patchServer(name, scope, (s) => ({ ...s, disabled: !enabled }));
    await this.reload();
  }

  async setToolEnabled(name: string, scope: McpScope, tool: string, enabled: boolean): Promise<void> {
    await this.store.patchServer(name, scope, (s) => {
      const set = new Set(s.disabledTools ?? []);
      if (enabled) set.delete(tool);
      else set.add(tool);
      return { ...s, disabledTools: Array.from(set) };
    });
    await this.reload();
  }

  async setAutoApprove(name: string, scope: McpScope, tool: string | undefined, autoApprove: boolean): Promise<void> {
    await this.store.patchServer(name, scope, (s) => {
      const set = new Set(s.autoApprove ?? []);
      const key = tool ?? '*';
      if (autoApprove) set.add(key);
      else set.delete(key);
      return { ...s, autoApprove: Array.from(set) };
    });
    await this.reload();
  }

  async dispose(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      await this.disconnect(runtime, 'disconnected');
    }
    this.runtimes.clear();
    this.listeners.clear();
  }
}

function connectionShape(cfg: ResolvedServerConfig): unknown {
  return {
    type: cfg.type,
    command: cfg.command,
    args: cfg.args,
    env: cfg.env,
    cwd: cfg.cwd,
    url: cfg.url,
    headers: cfg.headers,
    configPath: cfg.configPath,
  };
}
