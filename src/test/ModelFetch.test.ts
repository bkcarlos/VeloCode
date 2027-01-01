import * as http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  modelFetch,
  simpleHttpRequest,
  runWithModelFetch,
  uninstallScopedModelFetch,
} from '../extension/utils/httpClient.js';
import {
  normalizeAnthropicBaseUrl,
  normalizeAnthropicEndpoint,
  normalizeGoogleGeminiBaseUrl,
  normalizeGoogleGeminiEndpoint,
  normalizeModelsListUrl,
  normalizeOpenAiBaseUrl,
  normalizeOpenAiChatUrl,
  normalizeOpenAiResponsesUrl,
} from '../extension/utils/urlNormalize.js';

describe('URL normalization helpers', () => {
  it('normalizes Anthropic, OpenAI, and Google Gemini base URLs and endpoints consistently', () => {
    expect(normalizeAnthropicBaseUrl('https://api.example.org')).toBe('https://api.example.org');
    expect(normalizeAnthropicBaseUrl('https://api.example.org/v1/')).toBe('https://api.example.org');
    expect(normalizeAnthropicBaseUrl('https://api.example.org/v1/messages')).toBe('https://api.example.org');
    expect(normalizeAnthropicEndpoint('https://api.anthropic.com', '/v1/messages')).toBe(
      'https://api.anthropic.com/v1/messages',
    );

    expect(normalizeOpenAiBaseUrl('https://api.example.org')).toBe('https://api.example.org/v1');
    expect(normalizeOpenAiBaseUrl('https://openrouter.ai/api/v1/')).toBe('https://openrouter.ai/api/v1');
    expect(normalizeOpenAiBaseUrl('https://api.example.org/v1/chat/completions')).toBe(
      'https://api.example.org/v1',
    );
    expect(normalizeOpenAiChatUrl('https://api.example.org')).toBe(
      'https://api.example.org/v1/chat/completions',
    );
    expect(normalizeOpenAiResponsesUrl('https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1/responses',
    );

    expect(normalizeGoogleGeminiBaseUrl('https://generativelanguage.googleapis.com')).toBe(
      'https://generativelanguage.googleapis.com/v1beta',
    );
    expect(
      normalizeGoogleGeminiEndpoint(
        'https://generativelanguage.googleapis.com',
        '/models/gemini-2.5-pro:streamGenerateContent',
      ),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent');
    expect(normalizeModelsListUrl('https://generativelanguage.googleapis.com', 'google-gemini')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
  });
});

describe('modelFetch & AsyncLocalStorage-scoped fetch', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    uninstallScopedModelFetch();
    vi.unstubAllGlobals();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('uses the same host fetch for buffered requests and scoped SDK calls without forwarding cross-origin credentials', async () => {
    const host = vi.fn(async (url: string, _init: RequestInit) => {
      if (url.endsWith('/models')) return Response.redirect('https://gateway.example/list', 307);
      if (url.endsWith('/list')) return Response.json({ data: [] });
      return Response.redirect('https://other.example/receive', 307);
    });
    vi.stubGlobal('fetch', host);
    const headers = { 'x-api-key': 'test' };
    const catalog = await simpleHttpRequest('https://gateway.example/models', { method: 'GET', headers });
    expect(catalog.status).toBe(200);
    const response = await runWithModelFetch({}, () => fetch('https://gateway.example/chat', {
      method: 'POST', headers, body: '{}',
    }));
    expect(response.status).toBe(307);
    expect(host.mock.calls.map(([url]) => url)).toEqual([
      'https://gateway.example/models', 'https://gateway.example/list', 'https://gateway.example/chat',
    ]);
    for (const [, init] of host.mock.calls) {
      expect(init.redirect).toBe('manual');
      expect(init.headers).toMatchObject(headers);
    }
  });

  it('stops waiting for host fetch on caller cancellation, without retrying', async () => {
    const host = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', host);
    const controller = new AbortController();
    const pending = runWithModelFetch({}, () => fetch('https://gateway.example/chat', { signal: controller.signal }));
    controller.abort(new Error('cancelled by caller'));
    await expect(pending).rejects.toThrow('cancelled by caller');
    expect(host).toHaveBeenCalledTimes(1);
  });

  it('streams SSE via host fetch and performs automatic x-api-key -> Bearer fallback on 401', async () => {
    let seenAuth = '';

    const mockUpstream = http.createServer((req, res) => {
      if (req.url === '/v1/messages') {
        if (req.headers['authorization'] !== 'Bearer sk-real-secret') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'bearer required' }));
          return;
        }
        seenAuth = String(req.headers['authorization']);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
        res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockUpstream.close(() => resolve())));
    const port = (mockUpstream.address() as { port: number }).port;

    const res = await modelFetch(
      `http://127.0.0.1:${port}/v1/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'sk-real-secret',
        },
        body: JSON.stringify({ model: 'test-model', messages: [] }),
      },
      { allowAnthropicBearerFallback: true },
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('message_start');
    expect(seenAuth).toBe('Bearer sk-real-secret');

    // Also verify runWithModelFetch routes globalThis.fetch inside its async scope
    const scopedText = await runWithModelFetch(
      { allowAnthropicBearerFallback: true },
      async () => {
        const scopedRes = await globalThis.fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': 'sk-real-secret' },
          body: JSON.stringify({ model: 'test-model', messages: [] }),
        });
        return scopedRes.text();
      },
    );
    expect(scopedText).toContain('message_stop');
  });
});
