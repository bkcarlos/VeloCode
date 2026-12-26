import { admissionError, checkedPlanResponse } from '../agent/ChatGPTResponses.js';
import { oauthDefaults, type OAuthProtocol } from '../../shared/oauth.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as dns from 'node:dns/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import { Readable } from 'node:stream';
import * as tls from 'node:tls';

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
  headers: http.IncomingHttpHeaders;
  bodyText: string;
}

export interface DirectStreamResponse {
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
}

/**
 * Custom Node http.Agent subclasses that connect directly via tls.connect / net.connect.
 * This avoids VS Code Extension Host monkey-patches on https.request / globalThis.fetch
 * that can stall before socket assignment on macOS TUN / proxy setups.
 */
class DirectTlsAgent extends http.Agent {
  readonly protocol = 'https:';
  constructor() {
    super({ keepAlive: false });
  }
  override createConnection(options: http.ClientRequestArgs): net.Socket {
    const opts = options as http.ClientRequestArgs & { servername?: string };
    const host = String(opts.host || opts.hostname || 'localhost');
    const port = Number(opts.port || 443);
    const servername =
      opts.servername ||
      (typeof opts.hostname === 'string' && !net.isIP(opts.hostname)
        ? opts.hostname
        : !net.isIP(host)
          ? host
          : undefined);
    return tls.connect({ host, port, servername });
  }
}

class DirectTcpAgent extends http.Agent {
  readonly protocol = 'http:';
  constructor() {
    super({ keepAlive: false });
  }
  override createConnection(options: http.ClientRequestArgs): net.Socket {
    const host = String(options.host || options.hostname || 'localhost');
    const port = Number(options.port || 80);
    return net.connect({ host, port });
  }
}

const directTlsAgent = new DirectTlsAgent();
const directTcpAgent = new DirectTcpAgent();

/**
 * Opens a streaming HTTP/HTTPS request directly via http.ClientRequest + DirectTlsAgent/DirectTcpAgent.
 * Resolves as soon as upstream response headers arrive, exposing the raw IncomingMessage stream.
 */
export function openDirectHttpStream(
  rawUrl: string,
  options: SimpleHttpRequestOptions,
): Promise<DirectStreamResponse> {
  const maxRedirects = options.maxRedirects ?? 3;
  const log = options.logger;
  const startedAt = Date.now();
  const elapsed = () => `${Date.now() - startedAt}ms`;

  return new Promise<DirectStreamResponse>((resolve, reject) => {
    let settled = false;
    let activeReq: http.ClientRequest | null = null;
    let stage = 'initializing';

    const onAbort = () => {
      finishReject(new Error('Request aborted'));
    };

    const cleanup = () => {
      if (hardTimer) {
        clearTimeout(hardTimer);
      }
      options.signal?.removeEventListener('abort', onAbort);
    };

    const finishResolve = (res: DirectStreamResponse) => {
      if (settled) return;
      settled = true;
      if (hardTimer) {
        clearTimeout(hardTimer);
      }
      // Keep abort wired to destroy the active stream if caller aborts mid-stream
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
        const abortStream = () => {
          try {
            activeReq?.destroy();
            res.stream.destroy();
          } catch {
            // ignore
          }
        };
        if (options.signal.aborted) {
          abortStream();
        } else {
          options.signal.addEventListener('abort', abortStream, { once: true });
          res.stream.once('close', () => {
            options.signal?.removeEventListener('abort', abortStream);
          });
        }
      }
      resolve(res);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        activeReq?.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };

    if (options.signal?.aborted) {
      finishReject(new Error('Request aborted'));
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const hardTimer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            finishReject(
              new Error(
                `Request timed out after ${Math.round(options.timeoutMs! / 1000)}s while ${stage} (${rawUrl})`,
              ),
            );
          }, options.timeoutMs)
        : null;

    const execute = async (targetUrl: string, redirectsLeft: number) => {
      let parsed: URL;
      try {
        parsed = new URL(targetUrl);
      } catch {
        finishReject(new Error(`Invalid URL: ${targetUrl}`));
        return;
      }

      const isHttps = parsed.protocol === 'https:';
      const bodyBuf =
        options.body === undefined
          ? undefined
          : typeof options.body === 'string'
            ? Buffer.from(options.body, 'utf8')
            : options.body;

      if (log) {
        stage = `DNS lookup for ${parsed.hostname}`;
        try {
          const addrs = await dns.lookup(parsed.hostname, { all: true });
          if (settled) return;
          const ipSummary = addrs.map((a) => `${a.address}(v${a.family})`).join(', ');
          log.info(`[http] DNS ${parsed.hostname} -> [${ipSummary}] (${elapsed()})`);
          stage = `connecting to ${ipSummary || parsed.host}`;
        } catch (dnsErr) {
          if (settled) return;
          const msg = dnsErr instanceof Error ? dnsErr.message : String(dnsErr);
          log.warn(`[http] DNS lookup failed for ${parsed.hostname}: ${msg} (${elapsed()})`);
          finishReject(new Error(`DNS lookup failed for ${parsed.hostname}: ${msg}`));
          return;
        }
      } else {
        stage = `connecting to ${parsed.host}`;
      }

      const headers: Record<string, string> = {
        host: parsed.host,
        'user-agent': 'VeloCode/0.1.0',
        ...(options.headers ?? {}),
      };
      if (
        bodyBuf !== undefined &&
        !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')
      ) {
        headers['content-length'] = String(bodyBuf.byteLength);
      }

      const req = new http.ClientRequest(
        {
          protocol: isHttps ? 'https:' : 'http:',
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: options.method,
          headers,
          agent: isHttps ? directTlsAgent : directTcpAgent,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          log?.info(`[http] Response headers HTTP ${status} from ${parsed.host} (${elapsed()})`);
          const location = res.headers.location;
          if (
            location &&
            redirectsLeft > 0 &&
            (status === 301 || status === 302 || status === 307 || status === 308)
          ) {
            const nextUrl = URL.canParse(location, targetUrl) ? new URL(location, targetUrl) : undefined;
            if (nextUrl?.origin === parsed.origin) {
              res.resume();
              void execute(nextUrl.href, redirectsLeft - 1);
              return;
            }
          }

          finishResolve({
            status,
            statusText: res.statusMessage ?? '',
            headers: res.headers,
            stream: res,
          });
        },
      );

      activeReq = req;

      const attachSocketListeners = (socket: net.Socket) => {
        stage = `TCP connecting to ${parsed.host}`;
        log?.info(`[http] Socket assigned (${elapsed()})`);
        socket.on('connect', () => {
          stage = isHttps ? `TLS handshake with ${parsed.host}` : `sending request to ${parsed.host}`;
          log?.info(`[http] TCP connected to ${parsed.host} (${elapsed()})`);
        });
        socket.on('secureConnect', () => {
          stage = `waiting for HTTP response headers from ${parsed.host}`;
          log?.info(`[http] TLS handshake complete with ${parsed.host} (${elapsed()})`);
        });
      };

      if (req.socket) {
        attachSocketListeners(req.socket);
      } else {
        req.on('socket', attachSocketListeners);
      }

      req.on('error', (err) => {
        const code = (err as NodeJS.ErrnoException).code;
        finishReject(new Error(code ? `${err.message} (${code})` : err.message));
      });

      if (bodyBuf !== undefined && options.method !== 'GET' && options.method !== 'HEAD') {
        req.write(bodyBuf);
      }
      req.end();
    };

    void execute(rawUrl, maxRedirects);
  });
}

/**
 * Buffered HTTP/HTTPS request with a hard end-to-end timeout covering connection + full body read.
 */
export async function simpleHttpRequest(
  rawUrl: string,
  options: SimpleHttpRequestOptions,
): Promise<SimpleHttpResponse> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const forwardAbort = () => controller.abort();
  options.signal?.addEventListener('abort', forwardAbort, { once: true });

  try {
    const res = await openDirectHttpStream(rawUrl, {
      ...options,
      timeoutMs,
      signal: controller.signal,
    });

    const bodyText = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      res.stream.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      res.stream.on('end', () => {
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
      res.stream.on('error', (err) => {
        reject(
          timedOut
            ? new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s while reading response body (${rawUrl})`)
            : err,
        );
      });
    });

    return {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
      bodyText,
    };
  } catch (err) {
    if (timedOut) {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s (${rawUrl})`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', forwardAbort);
  }
}

export interface DirectFetchScopeOptions {
  oauth?: OAuthProtocol;
  planAccessToken?: string;
  logger?: SimpleHttpLogger;
  allowAnthropicBearerFallback?: boolean;
  connectTimeoutMs?: number;
}

const directFetchStorage = new AsyncLocalStorage<DirectFetchScopeOptions>();
let originalGlobalFetch: typeof globalThis.fetch | null = null;

// Use the same proxy-aware VS Code fetch as sign-in. Calling the scoped wrapper
// here would route Pi requests back into directFetch.
function chatGPTFetch(path: '/models' | '/responses', init: RequestInit): Promise<Response> {
  const hostFetch = originalGlobalFetch ?? globalThis.fetch;
  return hostFetch(oauthDefaults['oauth-chatgpt'].baseUrl + path, { ...init, redirect: 'error' });
}

export async function fetchChatGPTModels(accessToken: string, timeoutMs: number): Promise<SimpleHttpResponse> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await chatGPTFetch('/models', {
      method: 'GET', signal,
      headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` },
    });
    return {
      status: response.status,
      statusText: response.statusText,
      headers: { 'x-request-id': response.headers.get('x-request-id') ?? undefined },
      bodyText: await response.text(),
    };
  } catch (error) {
    if (signal.aborted) {
      throw new Error(`ChatGPT model list timed out after ${timeoutMs / 1000}s. Check VS Code proxy settings for api.openai.com.`);
    }
    throw error;
  }
}

async function fetchChatGPTStream(init: RequestInit, timeoutMs: number): Promise<Response> {
  // Limit time to response headers without cutting off a long-running SSE stream.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error('ChatGPT connection timed out.')), timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout.signal]) : timeout.signal;
  try {
    const response = await chatGPTFetch('/responses', { ...init, signal });
    if (!response.ok) {
      const requestId = response.headers.get('x-request-id') ?? undefined;
      const message = admissionError(await response.text(), response.status, requestId);
      return Response.json({ error: { message } }, { status: response.status });
    }
    return checkedPlanResponse(response);
  } finally {
    clearTimeout(timer);
  }
}

function flattenHeaders(raw?: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) {
    return out;
  }
  if (raw instanceof Headers) {
    raw.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(raw)) {
    for (const [key, value] of raw) {
      out[key.toLowerCase()] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) {
      out[key.toLowerCase()] = String(value);
    }
  }
  return out;
}

async function normalizeFetchBody(body: RequestInit['body']): Promise<Buffer | undefined> {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), 'utf8');
  }
  if (typeof (body as Blob).arrayBuffer === 'function') {
    return Buffer.from(await (body as Blob).arrayBuffer());
  }
  if (typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from(String(body), 'utf8');
}

function toFetchResponse(res: DirectStreamResponse): Response {
  const headers = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }

  const isNullBodyStatus =
    res.status === 101 || res.status === 204 || res.status === 205 || res.status === 304;

  if (isNullBodyStatus) {
    res.stream.resume();
    return new Response(null, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  const webStream = Readable.toWeb(res.stream) as ReadableStream<Uint8Array>;
  return new Response(webStream, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Scoped SDK transport. ChatGPT plan requests follow VS Code's network settings.
 * Other providers use the direct socket transport.
 */
export async function directFetch(
  input: string | URL | Request,
  init?: RequestInit,
  scope?: DirectFetchScopeOptions,
): Promise<Response> {
  let url: string;
  let method = init?.method;
  let headers: Record<string, string> = {};
  let rawBody = init?.body;
  let signal = init?.signal ?? undefined;

  if (typeof input === 'string') {
    url = input;
  } else if (input instanceof URL) {
    url = input.toString();
  } else {
    url = input.url;
    method = method ?? input.method;
    headers = flattenHeaders(input.headers);
    if (rawBody === undefined && input.body !== null) {
      rawBody = Buffer.from(await input.arrayBuffer());
    }
    signal = signal ?? input.signal;
  }

  headers = {
    ...headers,
    ...flattenHeaders(init?.headers),
  };
  if (scope?.oauth) {
    if (new URL(url).origin !== new URL(oauthDefaults[scope.oauth].baseUrl).origin) {
      throw new Error('Unexpected OAuth destination.');
    }
    if (scope.oauth === 'oauth-chatgpt') {
      if (url !== oauthDefaults['oauth-chatgpt'].baseUrl + '/responses' || method?.toUpperCase() !== 'POST') {
        throw new Error('Unexpected ChatGPT plan route.');
      }
      // Never let SDK environment defaults or custom headers change the billing credential.
      if (!scope.planAccessToken || headers.authorization !== `Bearer ${scope.planAccessToken}`) {
        throw new Error('Missing or mismatched ChatGPT plan authorization.');
      }
      delete headers['openai-organization'];
      delete headers['openai-project'];
    }
    // Pi's Google SDK always sends its apiKey option in this header.
    if (scope.oauth === 'oauth-gemini' && headers['x-goog-api-key']) {
      headers.authorization = `Bearer ${headers['x-goog-api-key']}`;
      delete headers['x-goog-api-key'];
    }
  }
  delete headers['host'];
  delete headers['content-length'];
  // Avoid compressed streams so SSE chunks decode cleanly without manual decompression
  headers['accept-encoding'] = 'identity';

  const effectiveMethod = (method ?? 'GET').toUpperCase();
  const bodyBuf =
    effectiveMethod === 'GET' || effectiveMethod === 'HEAD'
      ? undefined
      : await normalizeFetchBody(rawBody);

  const timeoutMs = scope?.connectTimeoutMs ?? 45_000;
  if (scope?.oauth === 'oauth-chatgpt') {
    return fetchChatGPTStream({ method: effectiveMethod, headers, body: bodyBuf, signal }, timeoutMs);
  }
  scope?.logger?.info(`[http] DirectFetch ${effectiveMethod} ${url}`);

  let streamRes = await openDirectHttpStream(url, {
    maxRedirects: scope?.oauth ? 0 : undefined,
    method: effectiveMethod,
    headers,
    body: bodyBuf,
    timeoutMs,
    logger: scope?.logger,
    signal,
  });

  // Fallback for third-party Anthropic gateways requiring Authorization: Bearer instead of x-api-key
  if (
    scope?.allowAnthropicBearerFallback &&
    (streamRes.status === 401 || streamRes.status === 403) &&
    headers['x-api-key'] &&
    !headers['authorization']
  ) {
    streamRes.stream.resume();
    const bearerHeaders = { ...headers };
    const apiKey = bearerHeaders['x-api-key'];
    delete bearerHeaders['x-api-key'];
    bearerHeaders['authorization'] = `Bearer ${apiKey}`;
    scope.logger?.info(`[http] DirectFetch got HTTP ${streamRes.status}, retrying with Authorization: Bearer`);
    streamRes = await openDirectHttpStream(url, {
      method: effectiveMethod,
      headers: bearerHeaders,
      body: bodyBuf,
      timeoutMs,
      logger: scope.logger,
      signal,
    });
  }

  const response = toFetchResponse(streamRes);
  if (!scope?.oauth && response.status === 429) {
    const retryAfter = response.headers.get('retry-after');
    const limited = (await response.text()).includes('plan_limit_reached');
    const reason = limited ? 'plan_limit_reached. Plan limit reached.' : 'Rate limit reached.';
    const message = retryAfter ? `${reason} Retry-After: ${retryAfter}` : reason;
    return Response.json({ error: { message } }, { status: 429 });
  }
  return response;
}

/**
 * Installs a lightweight AsyncLocalStorage-scoped wrapper around `globalThis.fetch`.
 * Requests made inside `runWithDirectFetch(...)` use the scoped SDK transport,
 * while all other calls in the Extension Host pass straight through to the original `fetch`.
 */
export function installScopedDirectFetch(): void {
  if (originalGlobalFetch !== null) {
    return;
  }
  const baseFetch = globalThis.fetch;
  originalGlobalFetch = baseFetch;

  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const scope = directFetchStorage.getStore();
    if (scope) {
      return directFetch(input, init, scope);
    }
    return baseFetch(input as Parameters<typeof fetch>[0], init);
  }) as typeof globalThis.fetch;
}

export function uninstallScopedDirectFetch(): void {
  if (originalGlobalFetch !== null) {
    globalThis.fetch = originalGlobalFetch;
    originalGlobalFetch = null;
  }
}

export function runWithDirectFetch<T>(scope: DirectFetchScopeOptions, fn: () => T): T {
  installScopedDirectFetch();
  return directFetchStorage.run(scope, fn);
}
