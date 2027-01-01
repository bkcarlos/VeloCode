import { channel } from 'node:diagnostics_channel';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { admissionError, checkedPlanResponse, planPayload } from '../extension/agent/ChatGPTResponses.js';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { needsModelCatalog, ProfileManager } from '../extension/auth/ProfileManager.js';
import { buildPiModel } from '../extension/agent/PiModel.js';
import { modelFetch, fetchChatGPTModels, runWithModelFetch, uninstallScopedModelFetch } from '../extension/utils/httpClient.js';
import { refreshCredentials, signIn } from '../extension/auth/OAuth.js';

const { openBrowser, welcome, directRequest } = vi.hoisted(() => ({
  openBrowser: vi.fn(), welcome: vi.fn(), directRequest: vi.fn(),
}));

vi.mock('vscode', () => ({
  env: { language: 'en', openExternal: openBrowser },
  Uri: { parse: (uri: string) => uri },
  ProgressLocation: { Notification: 1 },
  window: {
    showInformationMessage: welcome,
    showOpenDialog: async () => ['client.json'],
    withProgress: (_: unknown, fn: Function) =>
      fn(null, { onCancellationRequested: () => ({ dispose() {} }) }),
  },
  workspace: { fs: { readFile: async () => Buffer.from(JSON.stringify({
    installed: { client_id: 'desktop', client_secret: 'local-client-secret', project_id: 'my-project' },
  })) } },
}));

// A model request must not bypass host fetch, even after a timeout.
vi.mock('node:http', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:http')>(),
  ClientRequest: directRequest,
}));

const dirs: string[] = [];
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'velo-oauth-test-'));
  dirs.push(dir);
  const state = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const context = {
    globalStorageUri: { fsPath: dir },
    globalState: {
      get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
      update: (key: string, value: unknown) => state.set(key, value),
    },
    secrets: {
      get: (key: string) => secrets.get(key),
      store: (key: string, value: string) => secrets.set(key, value),
      delete: (key: string) => secrets.delete(key),
    },
  } as never;
  return { manager: new ProfileManager(context), context, state, secrets };
}

const input = {
  name: 'Account', protocol: 'oauth-chatgpt' as const, signIn: true, modelId: '',
  baseUrl: 'https://gateway.invalid', apiKey: 'ignored-key', customHeaders: { authorization: 'ignored-header' },
};
const expired = { access: 'expired', refresh: 'zero', expires: Date.now() - 1 };
const keys = generateKeyPair('RS256');
const planScope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const localFetch = globalThis.fetch;

function mockChatGPT() {
  const flow = {
    scope: planScope, subject: 'demo-account', wrongNonce: false, callbackId: 'oaiapp_demo',
    ttl: 3600, refreshError: '', denied: false, authorizations: [] as URL[], forms: [] as URLSearchParams[],
    tokenFailure: undefined as Response | undefined,
    api: [] as { url: string; init: RequestInit }[],
  };
  openBrowser.mockImplementation(async (uri: string) => {
    const url = new URL(uri);
    flow.authorizations.push(url);
    const callback = new URL(url.searchParams.get('redirect_uri')!);
    callback.searchParams.set('state', url.searchParams.get('state')!);
    callback.searchParams.set('code', 'local-code');
    if (flow.denied) callback.searchParams.set('error', 'access_denied');
    if (flow.callbackId) callback.searchParams.set('client_id', flow.callbackId);
    await localFetch(callback);
    return true;
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('https://api.openai.com/')) {
      flow.api.push({ url, init });
      if (url.endsWith('/models')) return Response.json({ models: [
        { visibility: 'list', slug: 'z-model', display_name: 'Preferred' },
        { visibility: 'hide', slug: 'internal' },
        { visibility: 'list', slug: 'a-model' },
      ] });
      return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (url === 'https://auth.openai.com/.well-known/jwks.json') {
      return Response.json({ keys: [await exportJWK((await keys).publicKey)] });
    }
    const form = init.body as URLSearchParams;
    flow.forms.push(form);
    if (url === 'https://auth.openai.com/api/accounts/oauth/revoke') return new Response('');
    expect(url).toBe('https://auth.openai.com/api/accounts/oauth/token');
    expect(form.get('resource')).toBe('https://api.openai.com/v1');
    expect(form.get('client_id')).toBe('oaiapp_demo');
    if (flow.tokenFailure) return flow.tokenFailure;
    const tokens = { token_type: 'Bearer', access_token: 'plan-access', refresh_token: 'plan-refresh',
      scope: flow.scope, expires_in: flow.ttl };
    if (form.get('grant_type') === 'refresh_token') {
      if (flow.refreshError) return Response.json({ error: flow.refreshError }, { status: 400 });
      return Response.json({ ...tokens, access_token: 'new-access', refresh_token: 'rotated', expires_in: 3600 });
    }
    const params = flow.authorizations.at(-1)!.searchParams;
    expect(form.get('redirect_uri')).toBe(params.get('redirect_uri'));
    expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(params.get('code_challenge'));
    const idToken = await new SignJWT({
      nonce: flow.wrongNonce ? 'wrong' : params.get('nonce'), email: 'test@example.org',
    }).setProtectedHeader({ alg: 'RS256' }).setIssuedAt().setExpirationTime('5m')
      .setIssuer('https://auth.openai.com').setAudience('oaiapp_demo').setSubject(flow.subject)
      .sign((await keys).privateKey);
    return Response.json({ ...tokens, id_token: idToken });
  });
  return flow;
}

afterEach(() => {
  uninstallScopedModelFetch();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('OAuth profiles', () => {
  it('uses the Google desktop client, validates state and exchanges PKCE only after a valid callback', async () => {
    const { manager, state } = setup();
    const localFetch = globalThis.fetch;
    let challenge = '';
    openBrowser.mockImplementation(async (uri: string) => {
      const params = new URL(uri).searchParams;
      expect(params.get('code_challenge_method')).toBe('S256');
      challenge = params.get('code_challenge')!;
      const callback = new URL(params.get('redirect_uri')!);
      callback.searchParams.set('code', 'demo-code');
      expect((await localFetch(callback)).status).toBe(400);
      callback.searchParams.set('state', params.get('state')!);
      expect((await localFetch(callback)).status).toBe(200);
      return true;
    });
    const exchange = vi.fn(async (url: string, options: RequestInit) => {
      if (url.startsWith('https://generativelanguage.googleapis.com/')) {
        if (options.method === 'GET') return Response.json({ models: [{ name: 'models/gemini-test' }] });
        return new Response('data: {"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      expect(url).toBe('https://oauth2.googleapis.com/token');
      const params = options.body as URLSearchParams;
      expect(params.get('code')).toBe('demo-code');
      expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(challenge);
      return Response.json({ access_token: 'google-access', refresh_token: 'google-refresh', expires_in: 3600 });
    });
    vi.stubGlobal('fetch', exchange);
    const saved = await manager.saveProfile({ ...input, protocol: 'oauth-gemini', googleLogin: 'json' });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([saved, ...state.values()])).not.toMatch(/google-access|google-refresh|local-client-secret|ignored/);
    const id = saved.profiles[0].id;
    expect((await manager.fetchModels(id)).models[0].id).toBe('gemini-test');
    const test = await manager.testConnection(id);
    expect(test.ok, test.message).toBe(true);
    const apiCalls = exchange.mock.calls.slice(1);
    expect(apiCalls).toHaveLength(2);
    for (const [url, init] of apiCalls) {
      expect(new URL(url).hostname).toBe('generativelanguage.googleapis.com');
      expect(init.redirect).toBe('error');
      expect(init.headers).toMatchObject({ authorization: 'Bearer google-access', 'x-goog-user-project': 'my-project' });
      expect(init.headers).not.toHaveProperty('x-goog-api-key');
    }
    expect(apiCalls[1][0]).toContain(':streamGenerateContent');
    expect(directRequest).not.toHaveBeenCalled();
    await manager.signOut(id);
    expect((await manager.testConnection(id)).ok).toBe(false);
  });

  it('detects blocked signing keys before opening the browser and hides the block page', async () => {
    const { manager, secrets } = setup();
    // Expire any cached keys from previous sign-ins without delaying the callback server.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3600_000);
    try {
      const fetchKeys = vi.fn(async () => new Response('<html>private address</html>', {
        status: 403, headers: { 'content-type': 'text/html', 'cf-ray': '0123456789abcdef-LHR' },
      }));
      vi.stubGlobal('fetch', fetchKeys);
      await expect(manager.saveProfile(input)).rejects.toThrow(
        /^ChatGPT signing key download blocked \(HTTP 403\)\. Check whether a VPN.*auth\.openai\.com\. Cloudflare Ray ID 0123456789abcdef-LHR\.$/,
      );
      expect(fetchKeys).toHaveBeenCalledTimes(1);
      expect(openBrowser).not.toHaveBeenCalled();
      expect(secrets.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the existing profile on a blocked exchange and shows only safe diagnostics', async () => {
    const { manager, secrets } = setup();
    const flow = mockChatGPT();
    const { profiles: [saved] } = await manager.saveProfile(input);
    const before = [...secrets];
    flow.tokenFailure = new Response('<html>private block page</html>', {
      status: 403, headers: { 'content-type': 'text/html', 'x-request-id': 'req_demo' },
    });
    await expect(manager.saveProfile({ ...input, id: saved.id })).rejects.toThrow(
      /^ChatGPT token exchange blocked \(HTTP 403\)\. Check whether a VPN.*auth\.openai\.com\. Request ID req_demo\.$/,
    );
    expect(flow.forms).toHaveLength(2);
    expect([...secrets]).toEqual(before);
    expect((await manager.resolveActiveProfile())?.apiKey).toBe('plan-access');
  });

  it('keeps a session on a regional 403 and omits the server message and malformed request ID', async () => {
    const { manager } = setup();
    const flow = mockChatGPT();
    flow.ttl = 10;
    await manager.saveProfile(input);
    flow.tokenFailure = Response.json({
      error: { code: 'unsupported_country_region_territory', message: 'private details' },
    }, { status: 403, headers: { 'x-request-id': 'invalid id' } });
    await expect(manager.resolveActiveProfile()).rejects.toThrow(
      /^ChatGPT session refresh blocked \(HTTP 403\)\. OpenAI does not support this country or region\.$/,
    );
    expect((await manager.listPublicProfiles())[0].signedIn).toBe(true);
  });

  it('uses the same host fetch for sign-in, the model list and Pi Responses without direct sockets', async () => {
    const { manager, state } = setup();
    const flow = mockChatGPT();
    const saved = await manager.saveProfile(input);
    const [profile] = saved.profiles;
    expect(profile).toMatchObject({ signedIn: true, planEnabled: true, hasApiKey: false });
    expect(JSON.stringify([saved, ...state.values()])).not.toMatch(/plan-access|plan-refresh|oaiapp_demo|ignored-key/);
    const url = flow.authorizations[0];
    expect(url.origin + url.pathname).toBe('https://auth.openai.com/api/accounts/authorize');
    const p = url.searchParams;
    expect(p.get('client_id')).toBe('dynamic_agent_client');
    expect(p.get('agent_name_hint')).toBe('VeloCode');
    expect(p.get('ext_agent_host_id')).toMatch(/^urn:uuid:/);
    expect(p.get('scope')).toBe(planScope);
    expect(p.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    expect(p.get('nonce')).toBeTruthy();
    const catalog = await manager.fetchModels(profile.id);
    expect(catalog.models.map(m => m.id)).toEqual(['z-model', 'a-model']);
    expect(catalog.profiles[0].modelId).toBe('z-model');
    const result = await manager.testConnection(profile.id);
    expect(result.ok, result.message).toBe(true);
    expect(directRequest).not.toHaveBeenCalled();
    expect(flow.api.map(({ url, init }) => [url, init.method])).toEqual([
      ['https://api.openai.com/v1/models', 'GET'],
      ['https://api.openai.com/v1/responses', 'POST'],
    ]);
    for (const { init } of flow.api) {
      expect(init.redirect).toBe('error');
      expect(init.headers).toMatchObject({ authorization: 'Bearer plan-access' });
      expect(init.headers).not.toHaveProperty('chatgpt-account-id');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
    const body = JSON.parse(await new Response(flow.api[1].init.body).text());
    expect(body).toMatchObject({ stream: true, store: false, model: 'z-model' });
    expect(body).not.toHaveProperty('max_output_tokens');
    expect(body.input).toBeInstanceOf(Array);
  });

  it('migrates ID-only ChatGPT catalogs and uses the standard window after reload and model changes', async () => {
    const { context, manager } = setup();
    mockChatGPT();
    const [profile] = (await manager.saveProfile(input)).profiles;
    expect(needsModelCatalog({ ...profile, availableModels: [{ id: 'gpt-6.3-astra' }] })).toBe(true);
    vi.stubGlobal('fetch', async () => Response.json({ models: [
      { visibility: 'list', slug: 'gpt-6.3-astra', context_window: 272000, max_context_window: 872000,
        supports_experimental_context: true, auto_compact_token_limit: null },
      { visibility: 'list', slug: 'gpt-6.2-sol', context_window: 500000, max_context_window: 872000,
        supports_experimental_context: false, auto_compact_token_limit: 420000 },
      { visibility: 'list', slug: 'unknown-model', context_window: -1, max_context_window: 872000 },
    ] }));
    const result = await manager.fetchModels(profile.id);
    expect(result.ok).toBe(true);
    const reloaded = new ProfileManager(context);
    const active = reloaded.getActiveProfile()!;
    expect(needsModelCatalog(active)).toBe(false);
    expect(active.availableModels?.[0]).toMatchObject({ contextWindow: 272000, maxContextWindow: 872000,
      supportsExperimentalContext: true });
    expect(active.availableModels?.[0]).not.toHaveProperty('autoCompactTokenLimit');
    expect(buildPiModel(active).contextWindow).toBe(272000);
    await reloaded.selectModel(profile.id, 'gpt-6.2-sol');
    expect(buildPiModel(reloaded.getActiveProfile()!).contextWindow).toBe(500000);
    expect(reloaded.getActiveProfile()!.availableModels?.[1]).toMatchObject({
      supportsExperimentalContext: false, autoCompactTokenLimit: 420000,
    });
    await reloaded.selectModel(profile.id, 'unknown-model');
    expect(buildPiModel(reloaded.getActiveProfile()!).contextWindow).toBe(200000);
  });

  it('does not allow custom context overrides on OAuth profiles', async () => {
    const { manager } = setup();
    mockChatGPT();
    const [profile] = (await manager.saveProfile(input)).profiles;
    await manager.fetchModels(profile.id);
    await expect(manager.setContextWindowOverride(profile.id, 'gpt-6.3-astra', 500000)).rejects.toThrow('API-key');
  });

  it('persists an explicit maximum budget per profile and model, and drops it if capacity disappears', async () => {
    const { context, manager } = setup();
    mockChatGPT();
    const [profile] = (await manager.saveProfile(input)).profiles;
    const astra = 'gpt-6.3-astra';
    const sol = 'gpt-6.2-sol';
    let maximum = 872000;
    vi.stubGlobal('fetch', async () => Response.json({ models: [
      { visibility: 'list', slug: astra, context_window: 272000, max_context_window: maximum,
        supports_experimental_context: false, contextWindowMode: 'maximum' },
      { visibility: 'list', slug: sol, context_window: 500000, max_context_window: 872000 },
    ] }));
    await manager.fetchModels(profile.id);
    const window = (mgr: ProfileManager) => buildPiModel(mgr.getActiveProfile()!).contextWindow;
    expect(window(manager)).toBe(272000);
    await expect(manager.setContextWindowMode(profile.id, sol, 'maximum')).rejects.toThrow('active model');
    await manager.setContextWindowMode(profile.id, astra, 'maximum');
    const reloaded = new ProfileManager(context);
    expect(window(reloaded)).toBe(872000);
    await reloaded.selectModel(profile.id, sol);
    expect(window(reloaded)).toBe(500000);
    maximum = 800000;
    await reloaded.fetchModels(profile.id);
    await reloaded.selectModel(profile.id, astra);
    expect(window(reloaded)).toBe(800000);
    await reloaded.setContextWindowMode(profile.id, astra, 'standard');
    expect(window(reloaded)).toBe(272000);
    await reloaded.setContextWindowMode(profile.id, astra, 'maximum');
    maximum = 272000;
    await reloaded.fetchModels(profile.id);
    expect(window(reloaded)).toBe(272000);
    await expect(reloaded.setContextWindowMode(profile.id, astra, 'maximum')).rejects.toThrow('no larger');
    maximum = 872000;
    await reloaded.fetchModels(profile.id);
    expect(window(reloaded)).toBe(272000);
  });

  it('logs only visible ChatGPT model IDs, field names and allowlisted numeric limits', async () => {
    const { context } = setup();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const manager = new ProfileManager(context, logger);
    mockChatGPT();
    const [profile] = (await manager.saveProfile(input)).profiles;
    vi.stubGlobal('fetch', async () => Response.json({ models: [
      { visibility: 'list', slug: 'gpt-6.3-astra', context_window: 123456, max_output_tokens: 8192,
        max_context_window: 'private-string', extra: { email: 'test@example.org' }, account_id: 987654,
        supports_experimental_context: false, auto_compact_token_limit: null,
        truncation_policy: { mode: 'tokens', limit: 10000, private: 'private-string' },
        supported_reasoning_levels: [{ effort: 'low', description: 'private-string' }, 'high', 'private-string'] },
      { visibility: 'hide', slug: 'hidden-model' },
      { visibility: 'list', slug: 'another-model' },
    ] }));
    const catalog = await manager.fetchModels(profile.id);
    expect(catalog.models.map(m => m.id)).toEqual(['gpt-6.3-astra', 'another-model']);
    const lines = logger.debug.mock.calls.map(([line]) => line);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('[ChatGPT Model Metadata]');
    expect(lines[0]).toContain('"model":"gpt-6.3-astra"');
    expect(lines[0]).toContain('"extra"');
    expect(lines[0]).toContain('"limits":{"context_window":123456,"max_output_tokens":8192}');
    expect(lines[0]).toContain('"supports_experimental_context":false');
    expect(lines[0]).toContain('"auto_compact_token_limit":null');
    expect(lines[0]).toContain('"supported_reasoning_levels":["low","high"]');
    expect(lines[0]).toContain('"truncation_policy":{"mode":"tokens","limit":10000}');
    expect(lines[1]).toContain('"limits":{}');
    expect(lines.join(' ')).not.toMatch(/private-string|987654|test@example.org|plan-access|hidden-model/);
  });

  it('returns cached models on deadline even if host proxy resolution ignores abort', async () => {
    const { manager } = setup();
    mockChatGPT();
    const [profile] = (await manager.saveProfile({ ...input, timeoutMs: 50 })).profiles;
    const cached = await manager.fetchModels(profile.id);
    expect(cached.ok).toBe(true);
    const stalled = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', stalled);
    const result = await manager.fetchModels(profile.id);
    expect(result.ok).toBe(false);
    expect(result.models).toEqual(cached.models);
    expect(result.message).toMatch(/timed out.*waiting for response headers.*http.proxy/);
    expect(stalled).toHaveBeenCalledTimes(1);
    expect(stalled.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(directRequest).not.toHaveBeenCalled();
  });

  it('isolates debug timing by model request and removes observers even after timeout', async () => {
    const create = channel('undici:request:create');
    const sent = channel('undici:request:bodySent');
    const headers = channel('undici:request:headers');
    const channels = [create, sent, headers, channel('undici:request:error')];
    const before = channels.map(ch => ch.hasSubscribers);
    const slow = vi.fn();
    const fast = vi.fn();
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      const request = { method: 'GET', path: '/v1/models', headers: 'secret-token' };
      create.publish({ request });
      sent.publish({ request });
      if (++calls === 1) return new Promise<Response>(() => {});
      headers.publish({ request, response: { headers: 'sensitive' } });
      return Response.json({ models: [] });
    });
    const pending = fetchChatGPTModels('plan-access', 30, slow);
    await fetchChatGPTModels('plan-access', 500, fast);
    await expect(pending).rejects.toThrow('timed out');
    expect(slow).toHaveBeenCalledWith(expect.stringMatching(/undici: create=\d+ms bodySent=\d+ms; total=\d+ms$/));
    expect(fast).toHaveBeenCalledWith(expect.stringMatching(/bodySent=\d+ms headers=\d+ms; total=\d+ms$/));
    expect(JSON.stringify([slow.mock.calls, fast.mock.calls])).not.toMatch(/secret-token|plan-access|sensitive/);
    expect(channels.map(ch => ch.hasSubscribers)).toEqual(before);
  });

  it('traces a stalled OpenAI proxy tunnel before GET and ignores other destinations', async () => {
    const trace = vi.fn();
    vi.stubGlobal('fetch', async () => {
      const request = { method: 'CONNECT', path: 'api.openai.com:443', headers: 'private' };
      const other = { method: 'CONNECT', path: 'unrelated.example:443' };
      channel('undici:request:create').publish({ request: other });
      channel('undici:request:create').publish({ request });
      channel('undici:request:bodySent').publish({ request });
      channel('undici:request:headers').publish({ request: other });
      return new Promise<Response>(() => {});
    });
    await expect(fetchChatGPTModels('plan-access', 20, trace)).rejects.toThrow('timed out');
    expect(trace).toHaveBeenCalledWith(expect.stringMatching(
      /^\[ChatGPT Model Request\] undici: proxy\.create=\d+ms proxy\.bodySent=\d+ms; total=\d+ms$/,
    ));
  });

  it('reports a network error code without exposing proxy details', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET', message: 'private proxy' } });
    });
    await expect(fetchChatGPTModels('plan-access', 500)).rejects.toThrow(
      /^ChatGPT model list failed while waiting for response headers \(ECONNRESET\)\. Check VS Code proxy settings \(http.proxy\) for api.openai.com\.$/,
    );
  });

  it('times out while reading the model list and never falls back to a direct socket', async () => {
    vi.stubGlobal('fetch', async (_url: string, { signal }: RequestInit) => new Response(new ReadableStream({
      start(controller) {
        signal!.addEventListener('abort', () => controller.error(signal!.reason));
      },
    })));
    await expect(fetchChatGPTModels('plan-access', 20)).rejects.toThrow(/timed out.*reading response body.*proxy settings/);
    expect(directRequest).not.toHaveBeenCalled();
  });

  it('keeps cancellation wired after ChatGPT response headers and strips SDK billing overrides', async () => {
    const abort = new AbortController();
    let hostSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      hostSignal = init.signal!;
      expect(init.headers).not.toHaveProperty('openai-project');
      expect(init.headers).not.toHaveProperty('openai-organization');
      return new Response('data: {"type":"response.completed"}\n\n');
    });
    const response = await runWithModelFetch({ oauth: 'oauth-chatgpt', planAccessToken: 'plan' },
      () => fetch('https://api.openai.com/v1/responses', {
        method: 'POST', signal: abort.signal, headers: {
          authorization: 'Bearer plan', 'OpenAI-Project': 'other', 'OpenAI-Organization': 'other',
        },
      }));
    expect(hostSignal?.aborted).toBe(false);
    abort.abort();
    expect(hostSignal?.aborted).toBe(true);
    await response.body?.cancel();
  });

  it('rotates once across multiple windows, revokes on signout and retains the same registration', async () => {
    const { manager, secrets, context } = setup();
    const second = new ProfileManager(context);
    const flow = mockChatGPT();
    flow.ttl = 20;
    const { profiles: [saved] } = await manager.saveProfile(input);
    const resolved = await Promise.all([manager, second, manager].map(m => m.resolveActiveProfile()));
    expect(resolved.every(r => r?.apiKey === 'new-access')).toBe(true);
    expect(flow.forms).toHaveLength(2);
    expect(flow.forms[1].has('scope')).toBe(false);
    await manager.signOut(saved.id);
    expect(flow.forms[2].get('token')).toBe('rotated');
    expect([...secrets.values()].join('')).not.toMatch(/rotated|new-access|eyJ/);
    expect((await manager.listPublicProfiles())[0].signedIn).toBe(false);
    flow.callbackId = '';
    await manager.saveProfile({ ...input, id: saved.id });
    const secondParams = flow.authorizations[1].searchParams;
    expect(secondParams.get('client_id')).toBe('oaiapp_demo');
    expect(secondParams.has('agent_name_hint')).toBe(false);
    expect(secondParams.has('id_token_hint')).toBe(false);
    expect(secondParams.get('ext_agent_host_id')).toBe(flow.authorizations[0].searchParams.get('ext_agent_host_id'));
    expect(welcome).toHaveBeenCalledTimes(1);
    await manager.deleteProfile(saved.id);
    expect(secrets.size).toBe(0);
  });

  it('keeps identity-only grants disabled until explicit consent and rejects a different identity', async () => {
    const { manager } = setup();
    const flow = mockChatGPT();
    flow.scope = 'openid profile email';
    const { profiles: [saved] } = await manager.saveProfile(input);
    expect(saved).toMatchObject({ signedIn: true, planEnabled: false });
    await expect(manager.resolveActiveProfile()).rejects.toThrow('Enable ChatGPT plan');
    expect(directRequest).not.toHaveBeenCalled();
    flow.scope = planScope;
    await manager.saveProfile({ ...input, id: saved.id });
    expect(flow.authorizations[1].searchParams.get('prompt')).toBe('consent');
    expect(flow.authorizations[1].searchParams.has('id_token_hint')).toBe(true);
    flow.subject = 'other';
    await expect(manager.saveProfile({ ...input, id: saved.id })).rejects.toThrow('Different ChatGPT');
    expect((await manager.resolveActiveProfile())?.apiKey).toBe('plan-access');
  });

  it('rejects denied consent, missing client IDs and incorrect nonce without overwriting the old profile', async () => {
    const { manager } = setup();
    const { profiles: [saved] } = await manager.saveProfile({
      name: 'API', protocol: 'anthropic', apiKey: 'old', baseUrl: '', modelId: '',
    });
    const flow = mockChatGPT();
    flow.denied = true;
    await expect(manager.saveProfile({ ...input, id: saved.id })).rejects.toThrow('declined');
    flow.denied = false;
    flow.callbackId = '';
    await expect(manager.saveProfile({ ...input, id: saved.id })).rejects.toThrow('registration');
    expect(flow.forms).toHaveLength(0);
    flow.callbackId = 'oaiapp_demo';
    flow.wrongNonce = true;
    await expect(manager.saveProfile({ ...input, id: saved.id })).rejects.toThrow('verify');
    expect((await manager.resolveActiveProfile())?.apiKey).toBe('old');
    openBrowser.mockResolvedValue(false);
    await expect(signIn('oauth-gemini', 'json')).rejects.toThrow('browser');
  });

  it('clears only terminal refresh failures and refuses legacy Codex tokens', async () => {
    const { manager, secrets } = setup();
    const flow = mockChatGPT();
    flow.ttl = 10;
    await manager.saveProfile(input);
    flow.refreshError = 'temporarily_unavailable';
    await expect(manager.resolveActiveProfile()).rejects.toThrow('refresh failed');
    expect((await manager.listPublicProfiles())[0].signedIn).toBe(true);
    flow.refreshError = 'invalid_grant';
    await expect(manager.resolveActiveProfile()).rejects.toThrow('expired');
    expect((await manager.listPublicProfiles())[0].signedIn).toBe(false);
    secrets.set([...secrets.keys()][0], JSON.stringify({ ...expired, expires: Date.now() + 3600_000 }));
    expect((await manager.resolveActiveProfile())?.apiKey).toBe('');
  });

  it('groups local functions and omits unsupported parameters for plan requests', () => {
    const tool = { type: 'function', name: 'Read' };
    const payload = planPayload({
      model: 'demo', input: [{ role: 'system' }, { type: 'function_call', name: 'Read' }],
      tools: [tool], temperature: 1, max_output_tokens: 200, previous_response_id: 'prior',
    });
    expect(payload.input).toEqual([{ role: 'developer' }, { type: 'function_call', name: 'Read', namespace: 'velocode' }]);
    expect(payload.tools?.[0]).toMatchObject({ type: 'namespace', name: 'velocode', tools: [tool] });
    expect(payload).not.toHaveProperty('previous_response_id');
    expect(payload).not.toHaveProperty('temperature');
  });

  it('requires a completed stream and reports late plan errors', async () => {
    const check = (data: object) => checkedPlanResponse(new Response('data: ' + JSON.stringify(data) + '\n\n')).text();
    await expect(check({ type: 'response.incomplete' })).rejects.toThrow('incomplete');
    await expect(check({ type: 'response.output_text.delta', delta: 'partial' })).rejects.toThrow('response.completed');
    await expect(check({ type: 'response.failed', response: {
      error: { code: 'subscription_sharing_usage_limit_exceeded' },
    } })).rejects.toThrow('Manage usage');
  });

  it('treats legacy placeholder profiles as signed out even when they had a stored API key', async () => {
    const { manager, state, secrets } = setup();
    state.set('velocode.profiles.v1', [{
      name: 'Legacy', id: 'old', protocol: 'oauth-gemini',
      modelId: 'claude-sonnet-4-5', baseUrl: 'https://api.anthropic.com',
    }]);
    secrets.set('velocode.secret.apikey.old', 'legacy-key');
    const [profile] = await manager.listPublicProfiles();
    expect(profile).toMatchObject({
      modelId: 'gemini-flash-latest', baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      signedIn: false, hasApiKey: false,
    });
    expect((await manager.resolveActiveProfile())?.apiKey).toBe('');
    expect((await manager.fetchModels('old')).ok).toBe(false);
    expect(directRequest).not.toHaveBeenCalled();
  });

  it('retains the original Google refresh token and quota project if no replacement is returned', async () => {
    const client = { client_id: 'demo', client_secret: 'test', project_id: 'quota' };
    const exchange = vi.fn(async () => Response.json({ access_token: 'new', expires_in: 3600 }));
    vi.stubGlobal('fetch', exchange);
    const result = await refreshCredentials('oauth-gemini', { ...expired, client });
    expect(result).toMatchObject({ client, access: 'new', refresh: expired.refresh });
    expect(result.expires).toBeGreaterThan(Date.now());
  });

  it('refuses any fallback billing credential or non-Responses route', async () => {
    const opts = { oauth: 'oauth-chatgpt' as const, planAccessToken: 'plan-only' };
    const post = { method: 'POST', headers: { authorization: 'Bearer different-credential' } };
    await expect(modelFetch('https://api.openai.com/v1/responses', post, opts)).rejects.toThrow('authorization');
    await expect(modelFetch('https://api.openai.com/v1/chat/completions', post, opts)).rejects.toThrow('route');
    expect(directRequest).not.toHaveBeenCalled();
    expect(admissionError('{"detail":"workspace unavailable"}', 403, 'request-id')).toContain('workspace unavailable · request-id');
    expect(admissionError('{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}', 429))
      .toContain('https://chatgpt.com/settings/usage');
  });

  it('rejects unexpected destinations before opening a socket', async () => {
    await expect(modelFetch('https://gateway.invalid', {}, { oauth: 'oauth-gemini' })).rejects.toThrow('destination');
    expect(directRequest).not.toHaveBeenCalled();
  });
});
