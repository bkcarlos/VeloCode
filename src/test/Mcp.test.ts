import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from '@mariozechner/pi-ai';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, defaultValue: unknown) => defaultValue,
    }),
  },
}));

import type { ExtensionEventMessage } from '../shared/protocol.js';
import type { ChatMessage, ModelProfile, SessionDetail } from '../shared/types.js';
import { AgentRunner } from '../extension/agent/AgentRunner.js';
import { PolicyEngine } from '../extension/agent/PolicyEngine.js';
import { maskSecret, McpConfigStore } from '../extension/mcp/McpConfigStore.js';
import { McpManager } from '../extension/mcp/McpManager.js';

const tempDirs: string[] = [];
const managers: McpManager[] = [];
afterEach(async () => {
  while (managers.length) await managers.pop()!.dispose();
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function makeDirs() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req15-'));
  const globalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req15-g-'));
  tempDirs.push(root, globalDir);
  return { root, globalPath: path.join(globalDir, 'mcp.json') };
}

/** Minimal in-process MCP server exposing a read-only and a mutating tool. */
function createDemoServer(calls: string[]) {
  const server = new Server({ name: 'demo-server', version: '1.2.3' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'echo',
        description: 'Echo back the provided text',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'write_note',
        description: 'Persist a note',
        inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    calls.push(req.params.name);
    const args = (req.params.arguments ?? {}) as Record<string, string>;
    if (req.params.name === 'echo') return { content: [{ type: 'text', text: `echo: ${args.text}` }] };
    if (req.params.name === 'write_note') return { content: [{ type: 'text', text: `saved ${args.note}` }] };
    return { content: [{ type: 'text', text: 'unknown tool' }], isError: true };
  });
  return server;
}

function makeManager(store: McpConfigStore, root: string, calls: string[]) {
  const manager = new McpManager(store, () => root, '0.0.0-test', () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    void createDemoServer(calls).connect(serverSide);
    return clientSide;
  });
  managers.push(manager);
  return manager;
}

describe('REQ-15 McpConfigStore', () => {
  it('merges global, .mcp.json and .velo/mcp.json (workspace overrides) and infers transports', async () => {
    const { root, globalPath } = await makeDirs();
    await fs.writeFile(globalPath, JSON.stringify({ mcpServers: { shared: { command: 'global-cmd' }, onlyGlobal: { url: 'https://x.dev/sse' } } }));
    await fs.writeFile(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { compat: { type: 'http', url: 'https://api.dev/mcp', headers: { Authorization: 'Bearer secret-token' } } } }));
    await fs.mkdir(path.join(root, '.velo'), { recursive: true });
    await fs.writeFile(path.join(root, '.velo', 'mcp.json'), JSON.stringify({ mcpServers: { shared: { command: 'ws-cmd', args: ['-y'] } } }));

    const store = new McpConfigStore(globalPath, () => root);
    const { servers, errors } = await store.loadAll();
    expect(errors).toEqual([]);
    const byKey = Object.fromEntries(servers.map((s) => [`${s.scope}:${s.name}`, s]));
    expect(byKey['global:onlyGlobal'].type).toBe('sse');
    expect(byKey['workspace:compat'].type).toBe('http');
    expect(byKey['workspace:shared'].command).toBe('ws-cmd');
    expect(byKey['workspace:compat'].configPath).toBe(path.join(root, '.mcp.json'));
  });

  it('saves servers, preserves masked secrets and validates input', async () => {
    const { root, globalPath } = await makeDirs();
    const store = new McpConfigStore(globalPath, () => root);
    await store.saveServer('workspace', { name: 'gh', type: 'stdio', command: 'npx', args: ['-y', 'server-github'], env: { GITHUB_TOKEN: 'ghp_realsecret1234' } });
    // UI sends the masked value back unchanged -> raw secret must be preserved
    await store.saveServer('workspace', { name: 'gh', type: 'stdio', command: 'npx', args: ['-y', 'server-github', '--verbose'], env: { GITHUB_TOKEN: maskSecret('ghp_realsecret1234') } }, 'gh');
    const saved = JSON.parse(await fs.readFile(path.join(root, '.velo', 'mcp.json'), 'utf8'));
    expect(saved.mcpServers.gh.env.GITHUB_TOKEN).toBe('ghp_realsecret1234');
    expect(saved.mcpServers.gh.args).toContain('--verbose');
    await expect(store.saveServer('workspace', { name: 'bad name!', command: 'x' })).rejects.toThrow();
    await expect(store.saveServer('global', { name: 'remote', type: 'http', url: 'ftp://nope' })).rejects.toThrow();
  });
});

describe('REQ-15 McpManager connection & tool bridging', () => {
  it('connects, lists tools, bridges them as agent tools and honors tool toggles & auto-approve', async () => {
    const { root, globalPath } = await makeDirs();
    const store = new McpConfigStore(globalPath, () => root);
    await store.saveServer('global', { name: 'demo', type: 'stdio', command: 'unused-in-test' });
    const calls: string[] = [];
    const manager = makeManager(store, root, calls);
    const states: string[] = [];
    manager.onDidChange((s) => states.push(s.servers[0]?.status ?? 'none'));

    await manager.start();
    const state = manager.getState();
    expect(state.servers[0]).toMatchObject({ name: 'demo', status: 'connected', serverVersion: 'demo-server@1.2.3' });
    expect(state.servers[0].tools.map((t) => t.name)).toEqual(['echo', 'write_note']);
    expect(states).toContain('connecting');

    const tools = manager.getAgentTools();
    expect(tools.map((t) => t.name)).toEqual(['mcp__demo__echo', 'mcp__demo__write_note']);
    const res = await tools[0].execute('t1', { text: 'hi' });
    expect(res.content[0]).toEqual({ type: 'text', text: 'echo: hi' });
    expect(calls).toEqual(['echo']);

    expect(manager.resolveToolPolicy('mcp__demo__echo')).toMatchObject({ readOnly: true, autoApprove: false });
    expect(manager.resolveToolPolicy('mcp__demo__write_note')).toMatchObject({ readOnly: false, autoApprove: false });

    // Disabling a tool removes it from the model context
    await manager.setToolEnabled('demo', 'global', 'write_note', false);
    expect(manager.getAgentTools().map((t) => t.name)).toEqual(['mcp__demo__echo']);

    await manager.setAutoApprove('demo', 'global', 'write_note', true);
    await manager.setToolEnabled('demo', 'global', 'write_note', true);
    expect(manager.resolveToolPolicy('mcp__demo__write_note')?.autoApprove).toBe(true);

    // Disabling the whole server disconnects it
    await manager.setServerEnabled('demo', 'global', false);
    expect(manager.getState().servers[0].status).toBe('disabled');
    expect(manager.getAgentTools()).toEqual([]);
  });

  it('PolicyEngine asks for non-read-only MCP tools unless auto-approved', () => {
    const engine = new PolicyEngine({ approvalMode: 'silent-safe' });
    expect(engine.evaluate('mcp__demo__write_note', {}, [], { mcp: { server: 'demo', tool: 'write_note', autoApprove: false, readOnly: false } }).decision).toBe('ask');
    expect(engine.evaluate('mcp__demo__echo', {}, [], { mcp: { server: 'demo', tool: 'echo', autoApprove: false, readOnly: true } }).decision).toBe('allow');
    expect(engine.evaluate('mcp__demo__write_note', {}, [], { mcp: { server: 'demo', tool: 'write_note', autoApprove: true, readOnly: false } }).decision).toBe('allow');
    engine.allowForSession('mcp__demo__write_note', 'mcp:demo:write_note');
    expect(engine.evaluate('mcp__demo__write_note', {}, [], { mcp: { server: 'demo', tool: 'write_note', autoApprove: false, readOnly: false } }).decision).toBe('allow');
  });
});

describe('REQ-15 AgentRunner MCP integration', () => {
  it('exposes enabled MCP tools to the model, runs read-only tools silently and requests approval for sensitive ones', async () => {
    const { root, globalPath } = await makeDirs();
    const store = new McpConfigStore(globalPath, () => root);
    await store.saveServer('global', { name: 'demo', type: 'stdio', command: 'unused' });
    const calls: string[] = [];
    const manager = makeManager(store, root, calls);
    await manager.start();

    const events: ExtensionEventMessage[] = [];
    const seenTools: string[][] = [];
    let call = 0;
    const session: SessionDetail = { id: 's', title: 't', workspaceKey: 'k', createdAt: 0, updatedAt: 0, messageCount: 0, messages: [], agentMessages: [] };
    const profile: ModelProfile = { id: 'p', name: 'p', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', modelId: 'claude-sonnet-4-5' };
    const mk = (model: Model<Api>, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']) => {
      const msg: AssistantMessage = {
        role: 'assistant', content, api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason, timestamp: Date.now(),
      };
      const s = createAssistantMessageEventStream();
      s.push({ type: 'start', partial: msg });
      s.push({ type: 'done', reason: stopReason as 'stop', message: msg });
      s.end(msg);
      return s;
    };
    const runner = new AgentRunner(
      { resolveActiveProfile: async () => ({ profile, apiKey: 'k' }) } as never,
      new PolicyEngine({ approvalMode: 'silent-safe' }),
      { captureBeforeEdit: async () => {}, recordAfterEdit: async () => null } as never,
      {
        getActiveSession: () => session,
        listSessions: async () => [session],
        appendMessage: async (m: ChatMessage) => { session.messages.push(m); return session; },
        updateMessage: async (id: string, fn: (m: ChatMessage) => void) => { const t = session.messages.find((m) => m.id === id); if (t) fn(t); },
        saveAgentMessages: async () => {},
        saveActivePlan: async () => {},
      } as never,
      { getWorkspaceRoots: () => [root], buildPromptWithContext: (text: string) => ({ prompt: text, labels: [] }), toRelativePath: (a: string) => a } as never,
      { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
      (e) => {
        events.push(e);
        if (e.kind === 'event:approvalRequest') {
          setTimeout(() => runner.respondApproval(e.payload.approval.requestId, 'allow'), 5);
        }
      },
      {
        budgetOverride: () => ({ mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 }),
        thinkingPrefsOverride: () => ({ reasoningEffort: 'off', displayMode: 'auto-collapse' }),
        streamFnOverride: (model: Model<Api>, ctx: Context) => {
          call += 1;
          seenTools.push((ctx.tools ?? []).map((t) => t.name));
          if (call === 1) {
            return mk(model, [
              { type: 'text', text: 'Calling MCP tools.' },
              { type: 'toolCall', id: 'c1', name: 'mcp__demo__echo', arguments: { text: 'ping' } },
              { type: 'toolCall', id: 'c2', name: 'mcp__demo__write_note', arguments: { note: 'n1' } },
            ], 'toolUse') as never;
          }
          return mk(model, [{ type: 'text', text: 'done' }], 'stop') as never;
        },
      },
    );
    runner.setMcpManager(manager);

    await runner.sendMessage('use mcp');
    const start = Date.now();
    while (!events.some((e) => e.kind === 'event:assistantDone') && Date.now() - start < 10_000) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(seenTools[0]).toContain('mcp__demo__echo');
    expect(seenTools[0]).toContain('mcp__demo__write_note');
    expect(calls).toEqual(['echo', 'write_note']);
    const approvals = events.filter((e) => e.kind === 'event:approvalRequest');
    expect(approvals).toHaveLength(1);
    if (approvals[0].kind === 'event:approvalRequest') {
      expect(approvals[0].payload.approval.toolName).toBe('mcp__demo__write_note');
    }
    const assistantMsg = session.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.toolCalls?.find((t) => t.toolUseId === 'c1')?.resultPreview).toContain('echo: ping');
  });
});
