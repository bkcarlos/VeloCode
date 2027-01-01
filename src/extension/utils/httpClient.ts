import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { oauthDefaults, type OAuthProtocol } from '../../shared/oauth.js';
import { admissionError, checkedPlanResponse } from '../agent/ChatGPTResponses.js';

export interface SimpleHttpLogger {
  info(msg: string): void;
  warn(msg: string): void;
}

export interface SimpleHttpRequestOptions {
  method: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxRedirects?: number;
  logger?: SimpleHttpLogger;
  signal?: AbortSignal;
}

export interface SimpleHttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string | undefined>;
  bodyText: string;
}

export interface ModelFetchScope {
  oauth?: OAuthProtocol;
  planAccessToken?: string;
  logger?: SimpleHttpLogger;
  allowAnthropicBearerFallback?: boolean;
  connectTimeoutMs?: number;
}

const modelFetchStorage = new AsyncLocalStorage<ModelFetchScope>();
let originalGlobalFetch: typeof globalThis.fetch | null = null;

// Proxy resolution in the host may not observe cancellation promptly. Bound the caller
// independently, but keep the parent signal connected after SSE headers arrive.
async function withDeadline<T>(
  timeoutMs: number,
  parent: AbortSignal | null | undefined,
  timeoutMessage: () => string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent?.throwIfAborted();
  const timeout = new AbortController();
  const signal = parent ? AbortSignal.any([parent, timeout.signal]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(new Error(timeoutMessage())), timeoutMs);
  let onAbort: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([run(signal), interrupted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort!);
  }
}

// Always delegate networking to VS Code. Calling our own scoped wrapper here would recurse.
// Never let fetch forward provider credentials or custom headers to another origin.
async function hostRequest(url: string, init: RequestInit, maxRedirects = 3): Promise<Response> {
  const hostFetch = originalGlobalFetch ?? globalThis.fetch;
  const redirect = maxRedirects > 0 ? 'manual' : 'error';
  let target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Expected an HTTP(S) URL.');
  for (let remaining = maxRedirects; ; remaining--) {
    init.signal?.throwIfAborted();
    const response = await hostFetch(target.href, { ...init, redirect });
    const location = response.headers.get('location');
    if (remaining <= 0 || !location || ![301, 302, 307, 308].includes(response.status)) return response;
    const next = URL.canParse(location, target.href) ? new URL(location, target.href) : undefined;
    if (!next || next.origin !== target.origin) return response;
    await response.body?.cancel();
    target = next;
  }
}

async function bufferedRequest(
  url: string, options: SimpleHttpRequestOptions, label: string, hint = '',
): Promise<SimpleHttpResponse> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  let stage = 'waiting for response headers';
  return withDeadline(timeoutMs, options.signal,
    () => `${label} timed out after ${timeoutMs / 1000}s while ${stage}.${hint}`,
    async signal => {
      try {
        const response = await hostRequest(url, {
          method: options.method, headers: options.headers, body: options.body, signal,
        }, options.maxRedirects);
        stage = `reading response body (HTTP ${response.status})`;
        options.logger?.info(`[http] HTTP ${response.status} from ${new URL(url).host}`);
        return {
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers),
          bodyText: await response.text(),
        };
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        const cause = error instanceof Error ? error.cause : undefined;
        const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
        const detail = typeof code === 'string' && /^[A-Z0-9_]{1,48}$/.test(code) ? ` (${code})` : '';
        throw new Error(`${label} failed while ${stage}${detail}.${hint}`);
      }
    });
}

export function simpleHttpRequest(url: string, options: SimpleHttpRequestOptions): Promise<SimpleHttpResponse> {
  return bufferedRequest(url, options, 'Request');
}

// Undici's channels are process-wide. Match creation to this async call, then use
// request identity for later events (which can run in a pooled socket's context).
// Electron fetch may emit no Undici events; absence is not evidence of a failed connection.
const modelListTrace = new AsyncLocalStorage<symbol>();

async function traceModelList(run: () => Promise<SimpleHttpResponse>, debug: (line: string) => void) {
  const id = Symbol();
  const start = Date.now();
  const stages: string[] = [];
  const requests = new WeakMap<object, 'proxy.' | ''>();
  const subscriptions = ['create', 'bodySent', 'headers', 'error'].map(stage => {
    const events = channel(`undici:request:${stage}`);
    const listener = (message: unknown) => {
      const req = (message as { request?: { method?: string; path?: string } } | null)?.request;
      if (!req || typeof req !== 'object') return;
      if (stage === 'create' && modelListTrace.getStore() === id) {
        if (req.method === 'GET' && req.path === '/v1/models') requests.set(req, '');
        // A proxy tunnel can be created before the target GET is dispatched.
        if (req.method === 'CONNECT' && req.path === 'api.openai.com:443') requests.set(req, 'proxy.');
      }
      const prefix = requests.get(req);
      if (prefix !== undefined) stages.push(`${prefix}${stage}=${Date.now() - start}ms`);
    };
    events.subscribe(listener);
    return () => events.unsubscribe(listener);
  });
  try {
    return await modelListTrace.run(id, run);
  } finally {
    for (const unsubscribe of subscriptions) unsubscribe();
    debug(`[ChatGPT Model Request] undici: ${stages.join(' ') || 'no events'}; total=${Date.now() - start}ms`);
  }
}

export function fetchChatGPTModels(accessToken: string, timeoutMs: number, debug?: (line: string) => void): Promise<SimpleHttpResponse> {
  const hint = ' Check VS Code proxy settings (http.proxy) for api.openai.com.';
  const run = () => bufferedRequest(`${oauthDefaults['oauth-chatgpt'].baseUrl}/models`, {
    method: 'GET', timeoutMs, maxRedirects: 0,
    headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` },
  }, 'ChatGPT model list', hint);
  return debug ? traceModelList(run, debug) : run();
}

/** Apply provider-specific auth and response handling only to Pi SDK requests. */
export async function modelFetch(
  input: string | URL | Request,
  init?: RequestInit,
  scope: ModelFetchScope = {},
): Promise<Response> {
  const request = typeof input === 'string' || input instanceof URL ? undefined : input;
  const url = request?.url ?? String(input);
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  const signal = init?.signal ?? request?.signal;
  const headers = Object.fromEntries(new Headers(request?.headers));
  new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
  if (scope.oauth) {
    if (new URL(url).origin !== new URL(oauthDefaults[scope.oauth].baseUrl).origin) {
      throw new Error('Unexpected OAuth destination.');
    }
    if (scope.oauth === 'oauth-chatgpt') {
      if (url !== oauthDefaults['oauth-chatgpt'].baseUrl + '/responses' || method !== 'POST') {
        throw new Error('Unexpected ChatGPT plan route.');
      }
      if (!scope.planAccessToken || headers.authorization !== `Bearer ${scope.planAccessToken}`) {
        throw new Error('Missing or mismatched ChatGPT plan authorization.');
      }
      delete headers['openai-organization'];
      delete headers['openai-project'];
    }
    if (scope.oauth === 'oauth-gemini' && headers['x-goog-api-key']) {
      headers.authorization = `Bearer ${headers['x-goog-api-key']}`;
      delete headers['x-goog-api-key'];
    }
  }
  delete headers.host;
  delete headers['content-length'];
  // SDK bodies must be replayable for same-origin redirects and gateway auth retries.
  const raw = init?.body ?? request?.body;
  const body = method === 'GET' || method === 'HEAD' || raw == null ? undefined
    : typeof raw === 'string' ? raw : await new Response(raw).arrayBuffer();
  const send = () => withDeadline(scope.connectTimeoutMs ?? 45_000, signal,
    () => 'Model connection timed out waiting for response headers.',
    requestSignal => hostRequest(url, { method, headers: { ...headers }, body, signal: requestSignal }, scope.oauth ? 0 : 3));

  let response = await send();
  if (scope.oauth === 'oauth-chatgpt') {
    if (!response.ok) {
      const requestId = response.headers.get('x-request-id') ?? undefined;
      const message = admissionError(await response.text(), response.status, requestId);
      return Response.json({ error: { message } }, { status: response.status });
    }
    return checkedPlanResponse(response);
  }
  if (!scope.oauth && scope.allowAnthropicBearerFallback && [401, 403].includes(response.status) &&
      headers['x-api-key'] && !headers.authorization) {
    await response.body?.cancel();
    headers.authorization = `Bearer ${headers['x-api-key']}`;
    delete headers['x-api-key'];
    scope.logger?.info(`[http] HTTP ${response.status}, retrying with Bearer authentication`);
    response = await send();
  }
  if (!scope.oauth && response.status === 429) {
    const retryAfter = response.headers.get('retry-after');
    const limited = (await response.text()).includes('plan_limit_reached');
    const reason = limited ? 'plan_limit_reached. Plan limit reached.' : 'Rate limit reached.';
    const message = retryAfter ? `${reason} Retry-After: ${retryAfter}` : reason;
    return Response.json({ error: { message } }, { status: 429 });
  }
  return response;
}

export function installScopedModelFetch(): void {
  if (originalGlobalFetch !== null) return;
  const baseFetch = globalThis.fetch;
  originalGlobalFetch = baseFetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const scope = modelFetchStorage.getStore();
    return scope ? modelFetch(input, init, scope) : baseFetch(input, init);
  }) as typeof globalThis.fetch;
}

export function uninstallScopedModelFetch(): void {
  if (originalGlobalFetch !== null) {
    globalThis.fetch = originalGlobalFetch;
    originalGlobalFetch = null;
  }
}

export function runWithModelFetch<T>(scope: ModelFetchScope, fn: () => T): T {
  installScopedModelFetch();
  return modelFetchStorage.run(scope, fn);
}
