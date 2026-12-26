import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import type { Credentials } from './OAuth.js';
import { oauthDefaults } from '../../shared/oauth.js';

const issuer = 'https://auth.openai.com';
const resource = oauthDefaults['oauth-chatgpt'].baseUrl;
const dynamicClient = 'dynamic_agent_client';
const direct = 'chatgpt.tokens.use.direct';
const requested = `openid profile email offline_access resource.invoke ${direct}`;
const jwks = createRemoteJWKSet(new URL('/.well-known/jwks.json', issuer), {
  [customFetch]: async (url, options) => {
    const response = await fetch(url, options);
    if (response.status === 403) {
      void response.body?.cancel().catch(() => {});
      throw forbidden(response, 'signing key download');
    }
    return response;
  },
});

export interface Registration {
  hostId: string;
  clientId: string;
  subject: string;
  email?: string;
  idToken?: string;
  scopes: string[];
}

export function hasPlan(account?: Registration): boolean {
  return Boolean(account?.scopes.includes(direct) && account.scopes.includes('resource.invoke'));
}

export class SessionExpired extends Error {}

// Only pass curated diagnostics through to the webview. An OAuth response or an
// HTML block page can contain credentials, account details or the user's IP.
export class ChatGPTAccessDenied extends Error {}

function forbidden(response: Response, operation: string, code?: string): ChatGPTAccessDenied {
  const headers = response.headers;
  let reason = 'Check network access to auth.openai.com and your account or workspace permissions.';
  if (code === 'unsupported_country_region_territory') {
    reason = 'OpenAI does not support this country or region.';
  } else if (code === 'subscription_sharing_user_not_eligible') {
    reason = 'This account or workspace is not eligible for ChatGPT plan usage.';
  } else if (code === 'access_denied' || code === 'unauthorized_client') {
    reason = 'Check whether your account or workspace allows this app.';
  } else if (headers.get('content-type')?.includes('text/html') || headers.get('cf-mitigated') === 'challenge') {
    reason = 'Check whether a VPN, proxy or network filter is blocking VS Code access to auth.openai.com.';
  }
  const requestId = headers.get('x-request-id');
  const ray = headers.get('cf-ray');
  const reference = requestId && /^[a-zA-Z0-9_-]{1,80}$/.test(requestId) ? ` Request ID ${requestId}.`
    : ray && /^[a-f0-9]{16}(?:-[A-Z]{3})?$/i.test(ray) ? ` Cloudflare Ray ID ${ray}.` : '';
  return new ChatGPTAccessDenied(`ChatGPT ${operation} blocked (HTTP 403). ${reason}${reference}`);
}

interface TokenResult {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string | { code: string };
}

async function exchange(params: Record<string, string>, signal?: AbortSignal): Promise<TokenResult> {
  const response = await fetch(`${issuer}/api/accounts/oauth/token`, {
    method: 'POST', redirect: 'error',
    body: new URLSearchParams({ ...params, resource }),
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  const data = (await response.json().catch(() => null) ?? {}) as TokenResult;
  if (!response.ok) {
    const code = typeof data.error === 'string' ? data.error : data.error?.code;
    if (params.grant_type === 'refresh_token' &&
        ['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
          'refresh_token_invalidated', 'refresh_token_reused'].includes(code ?? '')) {
      throw new SessionExpired('ChatGPT authorization expired. Sign in again in Settings.');
    }
    if (response.status === 403) {
      throw forbidden(response, params.grant_type === 'refresh_token' ? 'session refresh' : 'token exchange', code);
    }
    throw new Error(`ChatGPT authorization failed (HTTP ${response.status}). Try signing in again.`);
  }
  return data;
}

async function verifyIdentity(idToken: string, clientId: string, nonce?: string) {
  try {
    const { payload } = await jwtVerify(idToken, jwks, {
      issuer, audience: clientId, algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat'],
    });
    if (!payload.sub || typeof payload.sub !== 'string' ||
        (nonce && payload.nonce !== nonce) ||
        (payload.azp !== undefined && payload.azp !== clientId) ||
        (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId)) {
      throw new Error();
    }
    return { subject: payload.sub, email: typeof payload.email === 'string' ? payload.email : undefined };
  } catch (error) {
    if (error instanceof ChatGPTAccessDenied) throw error;
    throw new Error('Could not verify the ChatGPT identity. Sign in again.');
  }
}

function credentials(data: TokenResult, registration: Registration, renewing = false): Credentials {
  const scopes = typeof data.scope === 'string' ? data.scope.split(/\s+/) : renewing ? registration.scopes : [];
  const chatgpt = { ...registration, scopes };
  if (!hasPlan(chatgpt)) return { chatgpt, access: '', refresh: data.refresh_token ?? '', expires: 0 };
  if (typeof data.access_token !== 'string' || !data.access_token || typeof data.refresh_token !== 'string' ||
      !data.refresh_token || data.token_type?.toLowerCase() !== 'bearer' || typeof data.expires_in !== 'number' ||
      !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
    throw new Error('Incomplete ChatGPT plan credentials. Sign in again.');
  }
  return {
    chatgpt, access: data.access_token, refresh: data.refresh_token,
    expires: Date.now() + data.expires_in * 1000,
  };
}

export type BrowserGrant = (
  endpoint: string, path: string, params: Record<string, string>, signal: AbortSignal,
) => Promise<{ code: string; clientId?: string; verifier: string; redirectUri: string }>;

export async function loginChatGPT(
  grant: BrowserGrant, signal: AbortSignal, hostId: string, previous?: Registration,
): Promise<Credentials> {
  // Obtain the keys needed for ID token verification before asking the user
  // to authorize a registration that the extension host cannot complete.
  signal.throwIfAborted();
  if (!jwks.fresh) {
    try {
      await jwks.reload();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ChatGPTAccessDenied) throw error;
      throw new Error('Could not load ChatGPT signing keys. Check VS Code access to auth.openai.com.');
    }
    signal.throwIfAborted();
  }
  const nonce = randomBytes(32).toString('base64url');
  const params: Record<string, string> = {
    client_id: previous?.clientId ?? dynamicClient, ext_agent_host_id: hostId,
    scope: requested, resource, nonce,
  };
  if (!previous) params.agent_name_hint = 'VeloCode';
  else {
    if (previous.idToken) params.id_token_hint = previous.idToken;
    if (previous.idToken && !hasPlan(previous)) params.prompt = 'consent';
  }
  const callback = await grant(`${issuer}/api/accounts/authorize`, '/auth/callback', params, signal);
  const clientId = previous?.clientId ?? callback.clientId;
  if (!clientId || clientId === dynamicClient || (callback.clientId && callback.clientId !== clientId)) {
    throw new Error('Missing or mismatched ChatGPT registration. Sign in again.');
  }
  const data = await exchange({
    grant_type: 'authorization_code', code: callback.code, client_id: clientId,
    code_verifier: callback.verifier, redirect_uri: callback.redirectUri,
  }, signal);
  if (!data.id_token) throw new Error('ChatGPT did not return an ID token.');
  const identity = await verifyIdentity(data.id_token, clientId, nonce);
  if (previous && previous.subject !== identity.subject) {
    throw new Error('Different ChatGPT account. Create a new profile to use it.');
  }
  return credentials(data, { hostId, clientId, ...identity, idToken: data.id_token, scopes: [] });
}

export async function renewChatGPT(old: Credentials): Promise<Credentials> {
  const registration = old.chatgpt;
  if (!registration || !hasPlan(registration)) throw new Error('Authorize ChatGPT plan usage in Settings.');
  const data = await exchange({
    grant_type: 'refresh_token', client_id: registration.clientId, refresh_token: old.refresh,
  });
  if (data.id_token) {
    const identity = await verifyIdentity(data.id_token, registration.clientId);
    if (registration.subject !== identity.subject) throw new Error('ChatGPT account changed. Sign in again.');
    return credentials(data, { ...registration, ...identity, idToken: data.id_token }, true);
  }
  return credentials(data, registration, true);
}

// Revocation endpoint published by https://auth.openai.com/.well-known/openid-configuration
export async function revokeChatGPT(session: Credentials): Promise<boolean> {
  if (!session.chatgpt || !session.refresh) return true;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(500);
    try {
      const response = await fetch(`${issuer}/api/accounts/oauth/revoke`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        body: new URLSearchParams({
          client_id: session.chatgpt.clientId, token: session.refresh, token_type_hint: 'refresh_token',
        }),
      });
      if (response.status < 500) return response.status === 200;
    } catch { /* Retry a temporary network failure once before clearing local tokens. */ }
  }
  return false;
}
