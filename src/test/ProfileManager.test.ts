import * as http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { completeSimple, Type, type Context } from '@mariozechner/pi-ai';
import { buildPiModel, modelFetchScope, modelStreamOptions } from '../extension/agent/PiModel.js';
import { runWithModelFetch, uninstallScopedModelFetch } from '../extension/utils/httpClient.js';

vi.mock('vscode', () => ({ workspace: {} }));

import { parseModelsResponse, ProfileManager } from '../extension/auth/ProfileManager.js';
import { normalizeModelsListUrl } from '../extension/utils/urlNormalize.js';

function createMockContext() {
  const globalStore = new Map<string, unknown>();
  const secretStore = new Map<string, string>();
  return {
    globalState: {
      get: <T>(key: string, defaultValue?: T): T =>
        (globalStore.has(key) ? globalStore.get(key) : defaultValue) as T,
      update: async (key: string, value: unknown) => {
        globalStore.set(key, value);
      },
    },
    secrets: {
      get: async (key: string) => secretStore.get(key),
      store: async (key: string, value: string) => {
        secretStore.set(key, value);
      },
      delete: async (key: string) => {
        secretStore.delete(key);
      },
    },
  };
}

describe('parseModelsResponse & normalizeModelsListUrl', () => {
  it('accepts standard token limits across providers without using output or extended limits', () => {
    const models = parseModelsResponse({ data: [
      { id: 'anthropic', max_input_tokens: 200000, max_tokens: 16000 },
      { id: 'gateway', context_length: 128000 },
      { id: 'invalid', context_window: 0, context_length: 1.5, max_input_tokens: '8000', max_context_window: 872000 },
    ] });
    expect(models.map(m => m.contextWindow)).toEqual([200000, 128000, undefined]);
    const [gemini] = parseModelsResponse({ models: [{ name: 'models/gemini-test', inputTokenLimit: 1048576 }] });
    expect(gemini.contextWindow).toBe(1048576);
  });

  it('uses a matching Pi SDK model before family inference, never before upstream metadata', async () => {
    const ai = await import('@mariozechner/pi-ai');
    const profile = { id: 'one', name: 'API', protocol: 'openai-chat' as const,
      baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-4.1' };
    const sdkWindow = ai.getModels('openai').find(m => m.id === profile.modelId)!.contextWindow;
    expect(buildPiModel(profile, false, ai).contextWindow).toBe(sdkWindow);
    expect(buildPiModel({ ...profile, availableModels: [{ id: 'gpt-4.1', contextWindow: 64000 }] }, false, ai).contextWindow).toBe(64000);
  });

  it('normalizes /v1/models endpoint from various base URLs', () => {
    expect(normalizeModelsListUrl('https://api.anthropic.com')).toBe(
      'https://api.anthropic.com/v1/models',
    );
    expect(normalizeModelsListUrl('https://gateway.example.com/v1/')).toBe(
      'https://gateway.example.com/v1/models',
    );
    expect(normalizeModelsListUrl('https://gateway.example.com/v1/messages')).toBe(
      'https://gateway.example.com/v1/models',
    );
  });

  it('parses Anthropic, OpenAI, and Gemini style model list responses', () => {
    const anthropic = parseModelsResponse({
      data: [
        { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
        { id: 'claude-opus-4-1', display_name: 'Claude Opus 4.1' },
      ],
    });
    expect(anthropic).toEqual([
      { id: 'claude-opus-4-1', label: 'Claude Opus 4.1', ownedBy: undefined },
      { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', ownedBy: undefined },
    ]);

    const openaiWithNames = parseModelsResponse({
      object: 'list',
      data: [
        { id: 'gemini-4-neon', name: 'Gemini Neon', owned_by: 'google-antigravity' },
        { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', owned_by: 'google-antigravity' },
      ],
    });
    expect(openaiWithNames).toEqual([
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', ownedBy: 'google-antigravity' },
      { id: 'gemini-4-neon', label: 'Gemini Neon', ownedBy: 'google-antigravity' },
    ]);

    const gemini = parseModelsResponse({
      models: [
        { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
      ],
    });
    expect(gemini).toEqual([
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', ownedBy: undefined },
    ]);
  });
});

describe('ProfileManager auto-fetch models & multi-model switching', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('auto-fetches models on save (with Bearer fallback) and supports switching models', async () => {
    let sawBearerFallback = false;

    const mockServer = http.createServer((req, res) => {
      if (req.url !== '/v1/models') {
        res.writeHead(404);
        res.end();
        return;
      }
      // Require Bearer auth to exercise the automatic x-api-key -> Bearer fallback
      const auth = req.headers['authorization'];
      if (auth !== 'Bearer sk-test-key-123456') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bearer required' }));
        return;
      }
      sawBearerFallback = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'claude-opus-4-1', display_name: 'Claude Opus 4.1' },
            { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
            { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' },
          ],
        }),
      );
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockServer.close(() => resolve())));
    const port = (mockServer.address() as { port: number }).port;

    const ctx = createMockContext();
    const mgr = new ProfileManager(ctx as never);

    // Save profile first (non-blocking), then fetch models with Bearer fallback
    const saved = await mgr.saveProfile({
      name: 'Gateway A',
      protocol: 'anthropic',
      baseUrl: `http://127.0.0.1:${port}`,
      modelId: '',
      apiKey: 'sk-test-key-123456',
    });

    expect(saved.profiles).toHaveLength(1);

    const fetched = await mgr.fetchModels(saved.profiles[0].id, {
      autoSelectFirstIfEmpty: true,
    });

    expect(sawBearerFallback).toBe(true);
    expect(fetched.ok).toBe(true);
    expect(fetched.models).toHaveLength(3);
    expect(fetched.profiles[0].modelId).toBe('claude-sonnet-4-5');
    expect(fetched.profiles[0].availableModels).toHaveLength(3);

    // Switch model directly inside chat
    const switched = await mgr.selectModel(saved.profiles[0].id, 'claude-opus-4-1');
    expect(switched.modelId).toBe('claude-opus-4-1');
    expect(switched.profiles[0].modelId).toBe('claude-opus-4-1');

    const resolved = await mgr.resolveActiveProfile();
    expect(resolved?.profile.modelId).toBe('claude-opus-4-1');
  });
});

describe('Standard API profiles via Pi SDK', () => {
  const manager = () => new ProfileManager(createMockContext() as never);
  let server: http.Server;
  afterEach(async () => {
    uninstallScopedModelFetch();
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const chat = 'chatgpt/gpt-test';
  const anti = 'antigravity/claude-test';
  const key = 'mock-gateway-key';

  async function gateway(reply: (res: http.ServerResponse, index: number) => void) {
    const requests: { url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
    server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      requests.push({ url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : {} });
      if (req.url === '/v1/models') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: [
          { id: chat }, { id: anti }, { id: 'gemini-test', owned_by: 'google-antigravity' }, { name: 'Display only' },
        ] }));
        return;
      }
      reply(res, requests.length);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return { requests, input: { name: 'Local Gateway', baseUrl, apiKey: key, modelId: '' } };
  }

  it('keeps request options independent of host, model prefix and owner', async () => {
    const input = { name: 'Standard', baseUrl: 'https://api.example.org/v1', protocol: 'openai-chat' as const, apiKey: key, modelId: '' };
    const mgr = manager();
    const { profiles: [profile] } = await mgr.saveProfile(input);
    expect(profile.modelId).toBe('');
    const other = { ...profile, baseUrl: 'https://gateway.example.com', modelId: 'gpt-test',
      availableModels: [{ id: 'gpt-test', ownedBy: 'chatgpt' }] };
    for (const protocol of ['openai-chat', 'openai-responses', 'anthropic'] as const) {
      const baseline = { ...profile, protocol, modelId: 'normal-model' };
      for (const modelId of [chat, anti, 'gpt-test']) {
        const candidate = { ...other, protocol, modelId };
        expect(modelStreamOptions(candidate)).toEqual(modelStreamOptions(baseline));
        expect(modelStreamOptions(candidate).onPayload).toBeUndefined();
        expect(modelFetchScope(candidate)).toEqual(modelFetchScope(baseline));
      }
    }
    await expect(mgr.saveProfile(other)).rejects.toThrow('new instance');
    expect((await mgr.resolveActiveProfile())?.profile.baseUrl).toBe(input.baseUrl);
  });

  it('stores API-key context overrides per model, preserves them on catalog refresh, and validates bounds', async () => {
    const mgr = manager();
    const { input } = await gateway(() => {});
    const { profiles: [profile] } = await mgr.saveProfile({ ...input, protocol: 'openai-responses', modelId: 'custom/model' });
    await mgr.setContextWindowOverride(profile.id, profile.modelId, 384000);
    expect(buildPiModel(mgr.getActiveProfile()!).contextWindow).toBe(384000);
    const refreshed = await mgr.fetchModels(profile.id);
    expect(refreshed.ok).toBe(true);
    expect(buildPiModel(mgr.getActiveProfile()!).contextWindow).toBe(384000);
    expect(refreshed.models.find(m => m.id === profile.modelId)?.contextWindowOverride).toBe(384000);
    await expect(mgr.setContextWindowOverride(profile.id, profile.modelId, 999)).rejects.toThrow('between 1,000');
    await expect(mgr.setContextWindowOverride(profile.id, profile.modelId, 10_000_001)).rejects.toThrow('between 1,000');
    await expect(mgr.setContextWindowOverride(profile.id, profile.modelId, 1000.5)).rejects.toThrow('between 1,000');
    await expect(mgr.setContextWindowOverride('other', profile.modelId, 128000)).rejects.toThrow('API-key');
    await mgr.setContextWindowOverride(profile.id, profile.modelId, null);
    expect(buildPiModel(mgr.getActiveProfile()!).contextWindow).not.toBe(384000);
  });

  it('leaves manual model IDs and custom headers available on ordinary API profiles', async () => {
    const mgr = manager();
    const { profiles: [saved] } = await mgr.saveProfile({
      name: 'Compatible', baseUrl: 'https://gateway.example.com/v1', protocol: 'openai-responses',
      modelId: 'custom/model', apiKey: key, customHeaders: { 'x-project': 'test' },
    });
    expect(buildPiModel(saved).headers).toEqual({ 'x-project': 'test' });
    expect(modelStreamOptions(saved).onPayload).toBeUndefined();
    expect((await mgr.selectModel(saved.id, 'custom/other')).modelId).toBe('custom/other');
  });

  it('preserves full model IDs, tool history, text deltas and usage-only chunks', async () => {
    const { input, requests } = await gateway((res, index) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
      if (index === 2) {
        const tool = { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
        emit({ choices: [{ delta: { role: 'assistant', tool_calls: [tool] }, finish_reason: 'tool_calls' }] });
      } else {
        emit({ choices: [{ delta: { content: 'O' } }] });
        emit({ choices: [{ delta: { content: 'K' }, finish_reason: 'stop' }] });
        emit({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
      }
      res.end('data: [DONE]\n\n');
    });
    const mgr = manager();
    const { profiles: [{ id }] } = await mgr.saveProfile({ ...input, protocol: 'openai-chat', baseUrl: input.baseUrl + '/v1/chat/completions/' });
    const fetched = await mgr.fetchModels(id);
    expect(fetched.profiles[0].modelId).toBe('');
    expect(fetched.models.map(m => m.id)).toContain(anti);
    expect((await mgr.selectModel(id, 'gpt-test')).modelId).toBe('gpt-test');
    await mgr.selectModel(id, chat);
    const { profile, apiKey } = (await mgr.resolveActiveProfile())!;
    const context: Context = {
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hi', timestamp: 1 }],
      tools: [{ name: 'lookup', description: 'Lookup', parameters: Type.Object({}) }],
    };
    const run = () => runWithModelFetch(modelFetchScope(profile), () =>
      completeSimple(buildPiModel(profile), context, { apiKey, ...modelStreamOptions(profile) }));
    const first = await run();
    expect(first.stopReason, first.errorMessage).toBe('toolUse');
    expect(first.content[0]).toMatchObject({ type: 'toolCall', id: 'call_1', name: 'lookup' });
    context.messages.push(first, { role: 'toolResult', toolCallId: 'call_1', toolName: 'lookup',
      content: [{ type: 'text', text: 'found' }], isError: false, timestamp: 2 });
    const second = await run();
    expect(second.content[0]).toMatchObject({ type: 'text', text: 'OK' });
    expect(second.usage.totalTokens).toBe(5);
    expect(requests.map(r => r.url)).toEqual(['/v1/models', '/v1/chat/completions', '/v1/chat/completions']);
    for (const req of requests) expect(req.headers.authorization).toBe(`Bearer ${key}`);
    for (const { body } of requests.slice(1)) {
      expect(body).toEqual({ model: chat, stream: true, stream_options: { include_usage: true },
        tools: [expect.objectContaining({ type: 'function' })], messages: expect.any(Array) });
    }
    expect(requests[2].body.messages).toMatchObject([
      { role: 'system' }, { role: 'user' }, { role: 'assistant', tool_calls: [{ id: 'call_1' }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'found' },
    ]);
    const rotated = await mgr.saveProfile({ ...input, id, protocol: 'openai-chat', modelId: chat, apiKey: 'replacement' });
    expect(rotated.profiles[0].availableModels).toBeUndefined();
    expect(requests).toHaveLength(3);
  });

  it.each(['openai-responses', 'anthropic'] as const)('tests %s with the actual streaming adapter', async protocol => {
    const responses = protocol === 'openai-responses';
    const modelId = responses ? chat : anti;
    const { input, requests } = await gateway(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const events = responses ? [
        { type: 'response.output_item.added', item: { type: 'message', id: 'msg_1', content: [] } },
        { type: 'response.output_item.done', item: { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: 'OK' }] } },
        { type: 'response.completed', response: { status: 'completed' } },
      ] : [
        { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ];
      for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
    const mgr = manager();
    const { profiles: [{ id }] } = await mgr.saveProfile({ ...input, protocol, modelId, baseUrl: input.baseUrl + '/v1/' });
    const fetched = await mgr.fetchModels(id);
    expect(fetched.models.map(m => m.id)).toEqual([anti, chat, 'gemini-test']);
    expect(fetched.profiles[0].availableModels).toEqual(fetched.models);
    const result = await mgr.testConnection(id);
    expect(result.ok, result.message).toBe(true);
    expect(requests.map(r => r.url)).toEqual(['/v1/models', responses ? '/v1/responses' : '/v1/messages']);
    if (responses) {
      expect(requests[1].body).toEqual({ model: chat, input: expect.any(Array), stream: true, store: false });
      expect(requests[1].headers.authorization).toBe(`Bearer ${key}`);
    } else {
      expect(requests[1].body).toMatchObject({ model: anti, messages: [{ role: 'user' }], stream: true, max_tokens: 64 });
      expect(requests[1].headers).toMatchObject({ 'x-api-key': key, 'anthropic-version': '2023-06-01' });
      expect(requests[1].headers.authorization).toBeUndefined();
      const { profile, apiKey } = (await mgr.resolveProfileById(id))!;
      await runWithModelFetch(modelFetchScope(profile), () =>
        completeSimple(buildPiModel(profile), {
          systemPrompt: 'System', messages: [{ role: 'user', content: 'Hi', timestamp: 1 }],
        }, { apiKey, ...modelStreamOptions(profile) }));
      expect(requests[2].body).toMatchObject({ system: [{ type: 'text', text: 'System' }], messages: [{ role: 'user' }] });
      expect(requests[2].body.max_tokens).toBeGreaterThan(0);
    }
  });

  it('sends the selected model unchanged to Responses and lets the server reject unsupported models', async () => {
    const { input, requests } = await gateway(res => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unsupported model on this endpoint' } }));
    });
    const mgr = manager();
    const { profiles: [{ id }] } = await mgr.saveProfile({ ...input, protocol: 'openai-responses', modelId: chat });
    await mgr.fetchModels(id);
    for (const modelId of [anti, 'gemini-test', 'custom/unlisted']) {
      await mgr.selectModel(id, modelId);
      const result = await mgr.testConnection(id);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('Unsupported model on this endpoint');
      expect(requests.at(-1)).toMatchObject({ url: '/v1/responses', body: { model: modelId, stream: true } });
    }
    expect(requests).toHaveLength(4);
  });

  it.each(['plan_limit_reached', 'rate_limit_exceeded'])('reports HTTP 429 without retrying %s', async code => {
    const { input, requests } = await gateway(res => {
      res.writeHead(429, { 'retry-after': '20' });
      res.end(JSON.stringify({ error: { message: code + ' private data' } }));
    });
    const mgr = manager();
    const { profiles: [{ id }] } = await mgr.saveProfile({ ...input, protocol: 'openai-chat', modelId: chat });
    const result = await mgr.testConnection(id);
    expect(result.ok).toBe(false);
    expect(result.message).toContain(code === 'plan_limit_reached' ? code : 'Rate limit reached');
    expect(result.message).toContain('Retry-After: 20');
    expect(result.message).not.toContain('private data');
    expect(requests).toHaveLength(1);
  });
});
