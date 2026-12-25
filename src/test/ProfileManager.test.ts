import * as http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({}));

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
