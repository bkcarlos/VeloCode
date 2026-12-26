import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { McpScope, McpServerConfigInput, McpTransportType } from '../../shared/types.js';

/**
 * Reads/writes MCP server configuration in the standard `{ "mcpServers": { ... } }` format.
 *
 * Scopes:
 *  - global:    `<globalStorage>/mcp.json`
 *  - workspace: `<root>/.velo/mcp.json` (primary, written for new servers) and `<root>/.mcp.json`
 *               (standard file, read for compatibility and written back when a server came from it)
 * Workspace entries override global entries with the same name.
 */

export interface ResolvedServerConfig extends McpServerConfigInput {
  scope: McpScope;
  configPath: string;
  type: McpTransportType;
}

interface RawConfigFile {
  mcpServers?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

const MASK_PREFIX = '••••';

export function maskSecret(value: string): string {
  if (!value) return value;
  return value.length <= 4 ? MASK_PREFIX : `${MASK_PREFIX}${value.slice(-4)}`;
}

export function isMaskedValue(value: string): boolean {
  return typeof value === 'string' && value.startsWith(MASK_PREFIX);
}

export function maskRecord(rec?: Record<string, string>): Record<string, string> | undefined {
  if (!rec) return undefined;
  return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, maskSecret(String(v))]));
}

/** Restores masked values from the previous config so the UI never needs to see raw secrets. */
export function unmaskRecord(
  next: Record<string, string> | undefined,
  previous: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!next) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(next)) {
    if (!k.trim()) continue;
    out[k.trim()] = isMaskedValue(v) && previous?.[k] !== undefined ? previous[k] : v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function asStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
}

function asStringRecord(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (val !== undefined && val !== null) out[k] = String(val);
  }
  return out;
}

export function inferTransport(raw: Record<string, unknown>): McpTransportType {
  const t = typeof raw.type === 'string' ? raw.type.toLowerCase() : typeof raw.transport === 'string' ? String(raw.transport).toLowerCase() : '';
  if (t === 'sse') return 'sse';
  if (t === 'http' || t === 'streamable-http' || t === 'streamablehttp') return 'http';
  if (t === 'stdio') return 'stdio';
  const url = typeof raw.url === 'string' ? raw.url : typeof raw.serverUrl === 'string' ? raw.serverUrl : '';
  if (url) return /\/sse\/?$/.test(url) ? 'sse' : 'http';
  return 'stdio';
}

export function normalizeServer(name: string, raw: Record<string, unknown>): McpServerConfigInput {
  return {
    name,
    type: inferTransport(raw),
    command: typeof raw.command === 'string' ? raw.command : undefined,
    args: asStringArray(raw.args),
    env: asStringRecord(raw.env),
    cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined,
    url: typeof raw.url === 'string' ? raw.url : typeof raw.serverUrl === 'string' ? raw.serverUrl : undefined,
    headers: asStringRecord(raw.headers),
    disabled: raw.disabled === true || raw.enabled === false,
    disabledTools: asStringArray(raw.disabledTools),
    autoApprove: asStringArray(raw.autoApprove) ?? asStringArray(raw.alwaysAllow),
  };
}

function serialize(server: McpServerConfigInput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (server.type && server.type !== 'stdio') out.type = server.type;
  if (server.type === 'stdio' || (!server.type && server.command)) {
    if (server.command) out.command = server.command;
    if (server.args && server.args.length > 0) out.args = server.args;
    if (server.env && Object.keys(server.env).length > 0) out.env = server.env;
    if (server.cwd) out.cwd = server.cwd;
  } else {
    if (server.url) out.url = server.url;
    if (server.headers && Object.keys(server.headers).length > 0) out.headers = server.headers;
  }
  if (server.disabled) out.disabled = true;
  if (server.disabledTools && server.disabledTools.length > 0) out.disabledTools = server.disabledTools;
  if (server.autoApprove && server.autoApprove.length > 0) out.autoApprove = server.autoApprove;
  return out;
}

export function validateServer(server: McpServerConfigInput): string | undefined {
  if (!server.name || !/^[\w.-]{1,48}$/.test(server.name)) {
    return 'Server name must be 1-48 characters (letters, digits, "-", "_", ".").';
  }
  const type = server.type ?? (server.url ? 'http' : 'stdio');
  if (type === 'stdio' && !server.command?.trim()) return 'A command is required for stdio servers.';
  if (type !== 'stdio') {
    if (!server.url) return 'A URL is required for SSE / HTTP servers.';
    try {
      const u = new URL(server.url);
      if (!/^https?:$/.test(u.protocol)) return 'URL must use http or https.';
    } catch {
      return 'URL is invalid.';
    }
  }
  return undefined;
}

export class McpConfigStore {
  constructor(
    private readonly globalConfigPath: string,
    private readonly getWorkspaceRoot: () => string | undefined,
  ) {}

  getGlobalPath(): string {
    return this.globalConfigPath;
  }

  getWorkspacePath(): string | undefined {
    const root = this.getWorkspaceRoot();
    return root ? path.join(root, '.velo', 'mcp.json') : undefined;
  }

  private getWorkspaceCompatPath(): string | undefined {
    const root = this.getWorkspaceRoot();
    return root ? path.join(root, '.mcp.json') : undefined;
  }

  private async readFile(file: string): Promise<RawConfigFile | null> {
    try {
      const raw = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(raw) as RawConfigFile;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  async loadAll(): Promise<{ servers: ResolvedServerConfig[]; errors: string[] }> {
    const errors: string[] = [];
    const byName = new Map<string, ResolvedServerConfig>();
    const sources: Array<{ scope: McpScope; file?: string }> = [
      { scope: 'global', file: this.globalConfigPath },
      { scope: 'workspace', file: this.getWorkspaceCompatPath() },
      { scope: 'workspace', file: this.getWorkspacePath() },
    ];
    for (const src of sources) {
      if (!src.file) continue;
      let text: string;
      try {
        text = await fs.readFile(src.file, 'utf8');
      } catch {
        continue;
      }
      let parsed: RawConfigFile;
      try {
        parsed = JSON.parse(text) as RawConfigFile;
      } catch (err) {
        errors.push(`${src.file}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      for (const [name, raw] of Object.entries(parsed.mcpServers ?? {})) {
        if (!raw || typeof raw !== 'object') continue;
        const normalized = normalizeServer(name, raw);
        byName.set(name, {
          ...normalized,
          type: normalized.type ?? 'stdio',
          scope: src.scope,
          configPath: src.file,
        });
      }
    }
    return { servers: Array.from(byName.values()), errors };
  }

  async find(name: string, scope: McpScope): Promise<ResolvedServerConfig | undefined> {
    const { servers } = await this.loadAll();
    return servers.find((s) => s.name === name && s.scope === scope);
  }

  private resolveWritePath(scope: McpScope, existing?: ResolvedServerConfig): string {
    if (existing?.configPath) return existing.configPath;
    if (scope === 'global') return this.globalConfigPath;
    const ws = this.getWorkspacePath();
    if (!ws) throw new Error('No workspace folder is open; use the global scope instead.');
    return ws;
  }

  private async mutate(file: string, fn: (servers: Record<string, Record<string, unknown>>) => void): Promise<void> {
    const current = (await this.readFile(file)) ?? {};
    const servers = { ...(current.mcpServers ?? {}) };
    fn(servers);
    const next: RawConfigFile = { ...current, mcpServers: servers };
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  }

  async saveServer(scope: McpScope, server: McpServerConfigInput, originalName?: string): Promise<void> {
    const err = validateServer(server);
    if (err) throw new Error(err);
    const existing = await this.find(originalName ?? server.name, scope);
    const file = this.resolveWritePath(scope, existing);
    const merged: McpServerConfigInput = {
      ...server,
      env: unmaskRecord(server.env, existing?.env),
      headers: unmaskRecord(server.headers, existing?.headers),
      disabledTools: server.disabledTools ?? existing?.disabledTools,
      autoApprove: server.autoApprove ?? existing?.autoApprove,
    };
    await this.mutate(file, (servers) => {
      if (originalName && originalName !== server.name) delete servers[originalName];
      servers[server.name] = serialize(merged);
    });
  }

  async patchServer(name: string, scope: McpScope, patch: (s: McpServerConfigInput) => McpServerConfigInput): Promise<void> {
    const existing = await this.find(name, scope);
    if (!existing) throw new Error(`MCP server "${name}" not found.`);
    const next = patch({ ...existing });
    await this.mutate(existing.configPath, (servers) => {
      servers[name] = serialize(next);
    });
  }

  async deleteServer(name: string, scope: McpScope): Promise<void> {
    const existing = await this.find(name, scope);
    if (!existing) return;
    await this.mutate(existing.configPath, (servers) => {
      delete servers[name];
    });
  }

  async ensureFile(scope: McpScope): Promise<string> {
    const file = scope === 'global' ? this.globalConfigPath : this.getWorkspacePath();
    if (!file) throw new Error('No workspace folder is open.');
    try {
      await fs.access(file);
    } catch {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`, 'utf8');
    }
    return file;
  }
}
