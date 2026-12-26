import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import * as vscode from 'vscode';
import { ChatGPTAccessDenied, loginChatGPT, renewChatGPT, SessionExpired, type BrowserGrant, type Registration } from './ChatGPT.js';
import { authorizeGoogleCloud, chooseQuotaProject } from './GoogleCloud.js';
import type { OAuthProtocol } from '../../shared/oauth.js';

interface GoogleClient {
  client_id: string;
  client_secret: string;
  project_id: string;
}

export interface Credentials {
  access: string;
  refresh: string;
  expires: number;
  client?: GoogleClient;
  chatgpt?: Registration;
}

async function chooseGoogleClient(): Promise<GoogleClient> {
  const [file] = await vscode.window.showOpenDialog({
    title: 'Gemini OAuth · Google Cloud Desktop app client JSON',
    filters: { JSON: ['json'] },
    canSelectMany: false,
  }) ?? [];
  if (!file) throw new Error('Sign-in cancelled.');
  try {
    const data = await vscode.workspace.fs.readFile(file);
    const { client_id, client_secret, project_id } = JSON.parse(Buffer.from(data).toString()).installed;
    if (![client_id, client_secret, project_id].every(s => typeof s === 'string' && s.trim())) {
      throw new Error();
    }
    return { client_id, client_secret, project_id };
  } catch {
    throw new Error('Select a Google Cloud Desktop app OAuth client JSON with a project ID.');
  }
}

async function googleToken(client: GoogleClient, params: Record<string, string>, signal?: AbortSignal): Promise<Credentials> {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: client.client_id, client_secret: client.client_secret, ...params }),
    signal: signal ?? AbortSignal.timeout(20_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Google OAuth failed (HTTP ${response.status}). Check the client and sign in again.`);
  const data = await response.json() as { access_token?: string; refresh_token?: string; expires_in?: number };
  const refresh = data.refresh_token || params.refresh_token;
  if (!data.access_token || !refresh || !data.expires_in) throw new Error('Google OAuth returned incomplete credentials.');
  return { access: data.access_token, refresh, expires: Date.now() + data.expires_in * 1000, client };
}

async function loginWithGcloud(signal: AbortSignal): Promise<Credentials> {
  const { client_id, client_secret, refresh_token } = await authorizeGoogleCloud(signal);
  const client = { client_id, client_secret, project_id: '' };
  const credentials = await googleToken(client, { grant_type: 'refresh_token', refresh_token }, signal);
  client.project_id = await chooseQuotaProject(credentials.access, signal);
  return credentials;
}

async function openBrowser(url: string): Promise<void> {
  try {
    if (await vscode.env.openExternal(vscode.Uri.parse(url))) return;
  } catch {
    // Avoid exposing the authorization URL in errors.
  }
  throw new Error('Could not open the browser.');
}

const browserGrant: BrowserGrant = async (endpoint, path, params, signal) => {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(24).toString('base64url');
  const server = createServer();
  let redirectUri = '';
  try {
    const callback = await new Promise<{ code: string; clientId?: string }>((resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      server.on('error', reject);
      server.on('request', (req, res) => {
        const params = req.url?.startsWith(path + '?')
          ? new URLSearchParams(req.url.slice(path.length + 1))
          : undefined;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        if (req.method !== 'GET' || params?.get('state') !== state || params.getAll('state').length !== 1) {
          res.writeHead(400).end('Invalid OAuth callback.');
          return;
        }
        const code = params.get('code');
        if (!code || params.has('error') || params.getAll('code').length !== 1 || params.getAll('client_id').length > 1) {
          res.writeHead(400).end('Sign-in cancelled. Return to VS Code.');
          reject(new Error('Sign-in declined or cancelled.'));
          return;
        }
        res.end('Authorization received. Return to VS Code.');
        resolve({ code, clientId: params.get('client_id') ?? undefined });
      });
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') return reject(new Error('OAuth callback unavailable.'));
        redirectUri = `http://127.0.0.1:${address.port}${path}`;
        const query = new URLSearchParams({
          ...params, redirect_uri: redirectUri, response_type: 'code', state,
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
        });
        void openBrowser(`${endpoint}?${query}`).catch(reject);
      });
    });
    return { ...callback, verifier, redirectUri };
  } finally {
    server.close();
    server.closeAllConnections();
  }
};

async function loginGoogle(client: GoogleClient, signal: AbortSignal): Promise<Credentials> {
  const { code, verifier, redirectUri } = await browserGrant(
    'https://accounts.google.com/o/oauth2/v2/auth', '/callback',
    { client_id: client.client_id, scope: 'https://www.googleapis.com/auth/cloud-platform',
      access_type: 'offline', prompt: 'consent' }, signal,
  );
  return googleToken(client, {
    grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier,
  }, signal);
}

export async function signIn(
  protocol: OAuthProtocol, googleLogin: 'gcloud' | 'json' = 'gcloud',
  registration?: { hostId: string; previous?: Registration },
): Promise<Credentials> {
  const google = protocol === 'oauth-gemini';
  const client = google && googleLogin === 'json' ? await chooseGoogleClient() : undefined;
  return vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, cancellable: true,
    title: `VeloCode · Complete ${google ? 'Google' : 'ChatGPT'} sign-in in your browser`,
  }, async (_, token) => {
    const controller = new AbortController();
    const listener = token.onCancellationRequested(() => controller.abort(new Error('Sign-in cancelled.')));
    const timer = setTimeout(() => controller.abort(new Error('Sign-in timed out.')), 180_000);
    try {
      if (!google && !registration) throw new Error('Missing ChatGPT host ID.');
      const credentials = await (!google ? loginChatGPT(browserGrant, controller.signal, registration!.hostId, registration!.previous)
        : client ? loginGoogle(client, controller.signal)
        : loginWithGcloud(controller.signal));
      controller.signal.throwIfAborted();
      return credentials;
    } finally {
      clearTimeout(timer);
      listener.dispose();
    }
  });
}

export async function refreshCredentials(protocol: OAuthProtocol, old: Credentials): Promise<Credentials> {
  try {
    if (protocol === 'oauth-gemini') {
      if (!old.client) throw new Error();
      return await googleToken(old.client, { grant_type: 'refresh_token', refresh_token: old.refresh });
    }
    return await renewChatGPT(old);
  } catch (error) {
    if (error instanceof SessionExpired || error instanceof ChatGPTAccessDenied) throw error;
    throw new Error('OAuth refresh failed. Check your connection or sign in again in Settings.');
  }
}
