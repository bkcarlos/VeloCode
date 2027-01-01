import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { sameOrigin } from '../../shared/sameOrigin.js';
import type {
  ModelOption,
  ModelProfile,
  ModelProfilePublic,
  SaveProfileInput,
} from '../../shared/types.js';
import {
  normalizeGoogleGeminiEndpoint,
  normalizeModelsListUrl,
} from '../utils/urlNormalize.js';
import { fetchChatGPTModels, runWithDirectFetch, simpleHttpRequest } from '../utils/httpClient.js';
import { buildPiModel, modelFetchScope, modelStreamOptions } from '../agent/PiModel.js';
import { isOAuth, oauthDefaults, type OAuthProtocol } from '../../shared/oauth.js';
import { admissionError } from '../agent/ChatGPTResponses.js';
import { hasPlan } from './ChatGPT.js';
import { ChatGPTStore } from './ChatGPTStore.js';
import { refreshCredentials, signIn, type Credentials } from './OAuth.js';

export interface ProfileLogger {
  debug?(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

const PROFILES_KEY = 'velocode.profiles.v1';
const ACTIVE_PROFILE_KEY = 'velocode.activeProfileId.v1';
const SECRET_PREFIX = 'velocode.secret.apikey.';
const oauthKey = (id: string, protocol: OAuthProtocol) => `velocode.secret.${protocol}.${id}`;

function maskSecret(secret: string | undefined): string | undefined {
  if (!secret) {
    return undefined;
  }
  if (secret.length <= 8) {
    return '••••••••';
  }
  return `${secret.slice(0, 5)}••••${secret.slice(-4)}`;
}

/**
 * Parses model list responses across Anthropic (/v1/models), OpenAI-compatible gateways,
 * and Gemini-style { models: [...] } payloads into a deduplicated ModelOption array.
 */
export function parseModelsResponse(payload: unknown): ModelOption[] {
  let rawItems: unknown[] = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      // In an OpenAI-style catalog, name is a display label, not a route.
      rawItems = obj.data.some(item => typeof item?.id === 'string')
        ? obj.data.filter(item => typeof item === 'string' || typeof item?.id === 'string')
        : obj.data;
    } else if (Array.isArray(obj.models)) {
      rawItems = obj.models;
    }
  }

  const seen = new Map<string, ModelOption>();
  for (const item of rawItems) {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim();
      if (!seen.has(id)) {
        seen.set(id, { id });
      }
      continue;
    }
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const rawId =
      (typeof rec.id === 'string' && rec.id) ||
      (typeof rec.name === 'string' && rec.name.replace(/^models\//, '')) ||
      '';
    const id = rawId.trim();
    if (!id) {
      continue;
    }
    const label =
      (typeof rec.display_name === 'string' && rec.display_name.trim()) ||
      (typeof rec.displayName === 'string' && rec.displayName.trim()) ||
      (typeof rec.id === 'string' && typeof rec.name === 'string' && rec.name.trim()) ||
      undefined;
    const ownedBy =
      (typeof rec.owned_by === 'string' && rec.owned_by.trim()) ||
      (typeof rec.provider === 'string' && rec.provider.trim()) ||
      undefined;

    if (!seen.has(id)) {
      seen.set(id, {
        id,
        label: label && label !== id ? label : undefined,
        ownedBy,
      });
    }
  }

  return Array.from(seen.values()).sort((a, b) => a.id.localeCompare(b.id));
}

const CHATGPT_LIMIT_FIELDS = [
  'context_window', 'max_context_window', 'context_length', 'max_context_length',
  'effective_context_window_percent', 'auto_compact_token_limit',
  'max_input_tokens', 'max_output_tokens', 'max_tokens',
];

type ChatGPTModel = Record<string, unknown> & { visibility: string; slug: string; display_name?: string };

function parseChatGPTModels(payload: { models?: ChatGPTModel[] }, logger?: ProfileLogger): ModelOption[] {
  if (!Array.isArray(payload?.models)) return [];
  const result = new Map<string, ModelOption>();
  for (const item of payload.models) {
    if (item?.visibility !== 'list' || typeof item.slug !== 'string' || !item.slug) continue;
    if (logger?.debug) {
      // Discover new field names without logging arbitrary response values or nested objects.
      const fields = Object.keys(item).filter(key => /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key));
      const limits: Record<string, number> = {};
      for (const key of CHATGPT_LIMIT_FIELDS) {
        const value = item[key];
        if (typeof value === 'number' && Number.isFinite(value)) limits[key] = value;
      }
      const model = /^[a-zA-Z0-9._:-]{1,128}$/.test(item.slug) ? item.slug : '[redacted]';
      logger.debug(`[ChatGPT Model Metadata] ${JSON.stringify({ model, fields, limits })}`);
    }
    result.set(item.slug, { id: item.slug, label: item.display_name || item.slug });
  }
  return [...result.values()];
}

export interface ResolvedUpstreamProfile {
  profile: ModelProfile;
  apiKey: string;
}

export class ProfileManager {
  private readonly chatgpt: ChatGPTStore;
  private readonly pendingTokens = new Map<string, Promise<Credentials | undefined>>();

  // Coalesce concurrent requests (including parallel sub-agents) before reading a rotating refresh token.
  private credentials(id: string, protocol: OAuthProtocol): Promise<Credentials | undefined> {
    const key = oauthKey(id, protocol);
    const pending = this.pendingTokens.get(key);
    if (pending) return pending;
    const load = async () => {
      if (protocol === 'oauth-chatgpt') return this.chatgpt.credentials(id);
      const raw = await this.context.secrets.get(key);
      if (!raw) return;
      let current: Credentials;
      try {
        current = JSON.parse(raw);
        if (!current?.access || !current.refresh || !Number.isFinite(current.expires)) throw new Error();
      } catch {
        throw new Error('Invalid OAuth credentials. Sign in again in Settings.');
      }
      if (current.expires > Date.now() + 60_000) return current;
      const updated = await refreshCredentials(protocol, current);
      // A sign-out, deletion or new login may have happened during refresh.
      if (await this.context.secrets.get(key) !== raw) throw new Error('OAuth profile changed. Retry the request.');
      await this.context.secrets.store(key, JSON.stringify(updated));
      return updated;
    };
    const request = load().finally(() => this.pendingTokens.delete(key));
    this.pendingTokens.set(key, request);
    return request;
  }

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly logger?: ProfileLogger,
  ) {
    this.chatgpt = new ChatGPTStore(context);
  }

  private async clearOAuth(id: string, protocol: OAuthProtocol, forget = true): Promise<void> {
    if (protocol === 'oauth-chatgpt') return this.chatgpt.clear(id, forget);
    await this.context.secrets.delete(oauthKey(id, protocol));
  }

  private getStoredProfiles(): ModelProfile[] {
    return this.context.globalState.get<ModelProfile[]>(PROFILES_KEY, []).map(profile => {
      // Older builds saved the Anthropic defaults for the two placeholder protocols.
      if (!isOAuth(profile.protocol)) return profile;
      const defaults = oauthDefaults[profile.protocol];
      return {
        ...profile,
        baseUrl: defaults.baseUrl,
        modelId: !profile.modelId || profile.modelId === 'claude-sonnet-4-5' ? defaults.modelId : profile.modelId,
        customHeaders: undefined,
      };
    });
  }

  private async setStoredProfiles(profiles: ModelProfile[]): Promise<void> {
    await this.context.globalState.update(PROFILES_KEY, profiles);
  }

  getActiveProfileId(): string | null {
    const activeId = this.context.globalState.get<string | null>(ACTIVE_PROFILE_KEY, null);
    const profiles = this.getStoredProfiles();
    if (activeId && profiles.some((p) => p.id === activeId)) {
      return activeId;
    }
    return profiles[0]?.id ?? null;
  }

  async setActiveProfileId(id: string | null): Promise<string | null> {
    const profiles = this.getStoredProfiles();
    const valid = id && profiles.some((p) => p.id === id) ? id : (profiles[0]?.id ?? null);
    await this.context.globalState.update(ACTIVE_PROFILE_KEY, valid);
    return valid;
  }

  async listPublicProfiles(): Promise<ModelProfilePublic[]> {
    const profiles = this.getStoredProfiles();
    return Promise.all(
      profiles.map(async (profile) => {
        if (profile.protocol === 'oauth-chatgpt') {
          const status = await this.chatgpt.status(profile.id);
          return { ...profile, hasApiKey: false, ...status,
            availableModels: status.planEnabled ? profile.availableModels : undefined };
        }
        if (isOAuth(profile.protocol)) {
          const signedIn = Boolean(await this.context.secrets.get(oauthKey(profile.id, profile.protocol)));
          return { ...profile, hasApiKey: false, signedIn };
        }
        const key = await this.context.secrets.get(`${SECRET_PREFIX}${profile.id}`);
        return {
          ...profile,
          hasApiKey: Boolean(key && key.trim().length > 0),
          maskedApiKey: maskSecret(key),
        };
      }),
    );
  }

  async saveProfile(input: SaveProfileInput): Promise<{
    profiles: ModelProfilePublic[];
    activeProfileId: string | null;
    modelsFetchedCount?: number;
    modelsFetchError?: string;
  }> {
    const protocol = input.protocol;
    const oauth = isOAuth(protocol) ? protocol : undefined;
    const id = input.id?.trim() || `prof_${crypto.randomUUID().slice(0, 8)}`;
    const registration = input.signIn && protocol === 'oauth-chatgpt' ? await this.chatgpt.registration(id) : undefined;
    const credentials = oauth && input.signIn ? await signIn(oauth, input.googleLogin, registration) : undefined;
    const profiles = this.getStoredProfiles();
    const existingIndex = profiles.findIndex((p) => p.id === id);
    const existing = existingIndex >= 0 ? profiles[existingIndex] : undefined;

    if (credentials && input.id && !existing) throw new Error('Profile deleted during sign-in.');
    const sameProtocol = existing?.protocol === protocol;
    const defaultBaseUrl =
      input.protocol === 'openai-chat' || input.protocol === 'openai-responses'
        ? 'https://api.openai.com/v1'
        : input.protocol === 'google-gemini'
          ? 'https://generativelanguage.googleapis.com/v1beta'
          : 'https://api.anthropic.com';
    const baseUrl = oauth ? oauthDefaults[oauth].baseUrl : input.baseUrl.trim() || defaultBaseUrl;
    const changedInstance = existing && !isOAuth(existing.protocol) && !oauth && !sameOrigin(existing.baseUrl, baseUrl);
    if (changedInstance && !input.apiKey?.trim() && !input.clearApiKey) {
      throw new Error('Enter the API key for the new instance.');
    }
    const keepCatalog = sameProtocol && !credentials && existing.baseUrl === baseUrl &&
      (Boolean(oauth) || (!input.apiKey?.trim() && !input.clearApiKey));
    // Leave an unspecified model unset until the catalog is available. A
    // gateway may route different IDs to different accounts or subscriptions.
    const defaultModelId = oauth ? oauthDefaults[oauth].modelId
      : protocol === 'google-gemini' ? 'gemini-2.5-pro'
      : !sameOrigin(baseUrl, defaultBaseUrl) ? ''
      : protocol === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o';

    const sanitized: ModelProfile = {
      id,
      name: input.name.trim() || 'Untitled Profile',
      protocol: input.protocol,
      baseUrl,
      modelId: input.modelId.trim() || (keepCatalog && existing.modelId) || defaultModelId,
      smallFastModelId: input.smallFastModelId?.trim() || undefined,
      customHeaders: oauth ? undefined : input.customHeaders,
      timeoutMs: input.timeoutMs,
      availableModels: keepCatalog ? existing.availableModels : undefined,
      modelsFetchedAt: keepCatalog ? existing.modelsFetchedAt : undefined,
    };

    if (protocol === 'oauth-chatgpt' && credentials) {
      await this.chatgpt.save(id, credentials);
    } else if (oauth && credentials) {
      await this.context.secrets.store(oauthKey(id, oauth), JSON.stringify(credentials));
    }

    if (existingIndex >= 0) {
      profiles[existingIndex] = sanitized;
    } else {
      profiles.push(sanitized);
    }

    // Do not expose the previous instance's key under a new URL, even if saving the new key fails.
    if (changedInstance) await this.context.secrets.delete(`${SECRET_PREFIX}${id}`);
    await this.setStoredProfiles(profiles);

    if (existing && !sameProtocol && isOAuth(existing.protocol)) {
      await this.clearOAuth(id, existing.protocol);
    }
    if (oauth || input.clearApiKey) {
      await this.context.secrets.delete(`${SECRET_PREFIX}${id}`);
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim().length > 0) {
      await this.context.secrets.store(`${SECRET_PREFIX}${id}`, input.apiKey.trim());
    }

    const activeProfileId = hasPlan(credentials?.chatgpt) ? id : this.getActiveProfileId() ?? id;
    await this.setActiveProfileId(activeProfileId);

    this.logger?.info(`Saved profile "${sanitized.name}" (${sanitized.protocol}, ${sanitized.baseUrl})`);

    return {
      profiles: await this.listPublicProfiles(),
      activeProfileId: this.getActiveProfileId(),
    };
  }

  async selectModel(
    profileId: string,
    modelId: string,
  ): Promise<{
    profiles: ModelProfilePublic[];
    activeProfileId: string | null;
    modelId: string;
  }> {
    const cleanModel = modelId.trim();
    if (!cleanModel) {
      throw new Error('Model ID cannot be empty.');
    }

    const profiles = this.getStoredProfiles();
    const target = profiles.find((p) => p.id === profileId);
    if (!target) {
      throw new Error('Selected profile not found.');
    }

    if (target.protocol === 'oauth-chatgpt' && !target.availableModels?.some(m => m.id === cleanModel)) {
      throw new Error('Select an available ChatGPT model.');
    }
    target.modelId = cleanModel;
    if (target.availableModels && !target.availableModels.some((m) => m.id === cleanModel)) {
      target.availableModels = [{ id: cleanModel }, ...target.availableModels];
    }

    await this.setStoredProfiles(profiles);
    const activeProfileId = await this.setActiveProfileId(profileId);

    return {
      profiles: await this.listPublicProfiles(),
      activeProfileId,
      modelId: cleanModel,
    };
  }

  async fetchModels(
    id: string,
    opts?: { autoSelectFirstIfEmpty?: boolean },
  ): Promise<{
    ok: boolean;
    models: ModelOption[];
    message: string;
    profiles: ModelProfilePublic[];
    activeProfileId: string | null;
  }> {
    const resolved = await this.resolveProfileById(id);
    if (!resolved) {
      return {
        ok: false,
        models: [],
        message: 'Profile not found.',
        profiles: await this.listPublicProfiles(),
        activeProfileId: this.getActiveProfileId(),
      };
    }

    if (!resolved.apiKey) {
      return {
        ok: false,
        models: resolved.profile.availableModels ?? [],
        message: isOAuth(resolved.profile.protocol)
          ? 'Sign in to this profile in Settings first.'
          : 'API Key is empty. Configure credentials before fetching models.',
        profiles: await this.listPublicProfiles(),
        activeProfileId: this.getActiveProfileId(),
      };
    }

    const { protocol } = resolved.profile;
    const url = normalizeModelsListUrl(resolved.profile.baseUrl, protocol);
    const timeoutMs = Math.min(resolved.profile.timeoutMs ?? 12000, 15000);
    this.logger?.info(`Fetching models from ${url} (protocol=${resolved.profile.protocol})`);

    const requestWithHeaders = (authHeaders: Record<string, string>) =>
      simpleHttpRequest(url, {
        method: 'GET',
        maxRedirects: isOAuth(protocol) ? 0 : undefined,
        timeoutMs,
        logger: this.logger,
        headers: {
          accept: 'application/json',
          ...(resolved.profile.protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
          ...authHeaders,
          ...(resolved.profile.customHeaders ?? {}),
        },
      });

    try {
      const primaryAuth: Record<string, string> =
        protocol === 'google-gemini'
          ? { 'x-goog-api-key': resolved.apiKey }
          : protocol === 'anthropic'
            ? { 'x-api-key': resolved.apiKey }
            : { authorization: `Bearer ${resolved.apiKey}` };

      const fallbackAuth: Record<string, string> =
        protocol === 'anthropic'
          ? { authorization: `Bearer ${resolved.apiKey}` }
          : { 'x-api-key': resolved.apiKey };

      let response = protocol === 'oauth-chatgpt'
        ? await fetchChatGPTModels(resolved.apiKey, timeoutMs)
        : await requestWithHeaders(primaryAuth);

      // Fallback for third-party gateways that require the alternate auth header
      if (!isOAuth(protocol) && (response.status === 401 || response.status === 403)) {
        this.logger?.info(`fetchModels got HTTP ${response.status}, retrying with alternate auth header`);
        response = await requestWithHeaders(fallbackAuth);
      }

      if (response.status < 200 || response.status >= 300) {
        const errBody = protocol === 'oauth-chatgpt'
          ? admissionError(response.bodyText, response.status, response.headers['x-request-id']?.toString())
          : response.bodyText.slice(0, 200);
        this.logger?.warn(`fetchModels failed: HTTP ${response.status} from ${url}`);
        return {
          ok: false,
          models: resolved.profile.availableModels ?? [],
          message: `HTTP ${response.status} (${url}): ${errBody || response.statusText}`,
          profiles: await this.listPublicProfiles(),
          activeProfileId: this.getActiveProfileId(),
        };
      }

      const json = JSON.parse(response.bodyText);
      if (protocol === 'oauth-gemini' && Array.isArray(json?.models)) {
        json.models = json.models.filter((m: { supportedGenerationMethods?: string[] }) =>
          !m?.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'),
        );
      }
      const models = protocol === 'oauth-chatgpt' ? parseChatGPTModels(json, this.logger) : parseModelsResponse(json);
      if (protocol === 'oauth-chatgpt' && !models.length) {
        throw new Error('No visible models are available for this ChatGPT account.');
      }
      this.logger?.info(`Fetched ${models.length} model(s) from ${url}`);

      if (!isOAuth(protocol) && await this.context.secrets.get(`${SECRET_PREFIX}${id}`) !== resolved.apiKey) {
        throw new Error('API key changed. Refresh the model list.');
      }
      const profiles = this.getStoredProfiles();
      const target = profiles.find((p) => p.id === id);
      if (target?.protocol === protocol && target.baseUrl === resolved.profile.baseUrl) {
        target.availableModels = models;
        target.modelsFetchedAt = Date.now();
        if (protocol === 'oauth-chatgpt') {
          if (!models.some(m => m.id === target.modelId)) target.modelId = models[0].id;
        } else if (opts?.autoSelectFirstIfEmpty && !target.modelId && models.length > 0) {
          const preferred =
            models.find((m) => m.id.toLowerCase().includes('sonnet')) ?? models[0];
          target.modelId = preferred.id;
        }
        await this.setStoredProfiles(profiles);
      }

      return {
        ok: true,
        models,
        message: `Fetched ${models.length} model(s).`,
        profiles: await this.listPublicProfiles(),
        activeProfileId: this.getActiveProfileId(),
      };
    } catch (error) {
      const msg = error instanceof SyntaxError ? 'Invalid models response.' :
        error instanceof Error ? error.message : String(error);
      const proxySupport = vscode.workspace?.getConfiguration?.('http')?.get<string>('proxySupport');
      const hint =
        protocol !== 'oauth-chatgpt' && msg.includes('while connecting to ') && proxySupport === 'override'
          ? ' (Detected VS Code http.proxySupport="override" blocking socket creation; set http.proxySupport to "off" in VS Code Settings and reload the window.)'
          : '';
      this.logger?.error(`fetchModels error for ${url}`, msg);
      return {
        ok: false,
        models: this.getStoredProfiles().find(p => p.id === id)?.availableModels ?? [],
        message: `${msg}${hint}`,
        profiles: await this.listPublicProfiles(),
        activeProfileId: this.getActiveProfileId(),
      };
    }
  }

  async signOut(id: string) {
    const profile = this.getStoredProfiles().find(p => p.id === id);
    if (!profile || !isOAuth(profile.protocol)) throw new Error('OAuth profile not found.');
    await this.clearOAuth(id, profile.protocol, false);
    return { profiles: await this.listPublicProfiles(), activeProfileId: this.getActiveProfileId() };
  }

  async deleteProfile(id: string): Promise<{
    profiles: ModelProfilePublic[];
    activeProfileId: string | null;
  }> {
    const stored = this.getStoredProfiles();
    const target = stored.find(p => p.id === id);
    if (target && isOAuth(target.protocol)) {
      await this.clearOAuth(id, target.protocol);
    }
    const profiles = stored.filter((p) => p.id !== id);
    await this.setStoredProfiles(profiles);
    await this.context.secrets.delete(`${SECRET_PREFIX}${id}`);

    const currentActive = this.context.globalState.get<string | null>(ACTIVE_PROFILE_KEY, null);
    if (currentActive === id) {
      await this.setActiveProfileId(profiles[0]?.id ?? null);
    }

    return {
      profiles: await this.listPublicProfiles(),
      activeProfileId: this.getActiveProfileId(),
    };
  }

  async resolveActiveProfile(): Promise<ResolvedUpstreamProfile | null> {
    const activeId = this.getActiveProfileId();
    if (!activeId) {
      return null;
    }
    return this.resolveProfileById(activeId);
  }

  async resolveProfileById(id: string): Promise<ResolvedUpstreamProfile | null> {
    const profile = this.getStoredProfiles().find((p) => p.id === id);
    if (!profile) {
      return null;
    }
    if (isOAuth(profile.protocol)) {
      const credentials = await this.credentials(id, profile.protocol);
      return {
        profile: {
          ...profile,
          customHeaders: credentials?.client ? { 'x-goog-user-project': credentials.client.project_id } : undefined,
        },
        apiKey: credentials?.access ?? '',
      };
    }
    const apiKey = (await this.context.secrets.get(`${SECRET_PREFIX}${profile.id}`)) ?? '';
    return { profile, apiKey };
  }

  async testConnection(id: string): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    const resolved = await this.resolveProfileById(id);
    if (!resolved) {
      return { ok: false, latencyMs: 0, message: 'Profile not found.' };
    }
    if (!resolved.apiKey) {
      return { ok: false, latencyMs: 0, message: isOAuth(resolved.profile.protocol)
        ? 'Sign in to this profile in Settings first.' : 'API Key is empty. Please configure a key first.' };
    }
    const protocol = resolved.profile.protocol;
    if (!resolved.profile.modelId) {
      return { ok: false, latencyMs: 0, message: 'Select a model or enter a model ID in Settings.' };
    }
    if (protocol !== 'google-gemini') {
      const started = Date.now();
      const { profile, apiKey } = resolved;
      const { completeSimple } = await import('@mariozechner/pi-ai');
      const result = await runWithDirectFetch(modelFetchScope(profile, apiKey), () =>
        completeSimple(buildPiModel(profile), {
          messages: [{ role: 'user', content: 'Reply with OK.', timestamp: started }],
        }, { apiKey, maxTokens: 64, ...modelStreamOptions(profile), signal: AbortSignal.timeout(profile.timeoutMs ?? 25_000) }),
      );
      const latencyMs = Date.now() - started;
      const ok = result.stopReason !== 'error' && result.stopReason !== 'aborted' &&
        (isOAuth(protocol) || result.content.some(block => block.type === 'text' && block.text.trim()));
      return {
        ok, latencyMs,
        message: ok ? `Connected in ${latencyMs}ms · ${profile.modelId}` :
          result.errorMessage || (isOAuth(protocol) ? 'Connection failed. Check your model and sign-in status.' : 'The model returned no text.'),
      };
    }

    const url = normalizeGoogleGeminiEndpoint(
      resolved.profile.baseUrl,
      `/models/${encodeURIComponent(resolved.profile.modelId)}:generateContent`,
    );
    const requestBody = JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      generationConfig: { maxOutputTokens: 64 },
    });
    const buildHeaders = (authMode: 'primary' | 'fallback'): Record<string, string> => ({
      'content-type': 'application/json',
      ...(authMode === 'primary' ? { 'x-goog-api-key': resolved.apiKey } : { authorization: `Bearer ${resolved.apiKey}` }),
      ...resolved.profile.customHeaders,
    });

    const startedAt = Date.now();
    const timeoutMs = resolved.profile.timeoutMs ?? 25000;
    this.logger?.info(`Testing connection to ${url} (protocol=${protocol}, model=${resolved.profile.modelId})`);

    try {
      let response = await simpleHttpRequest(url, {
        method: 'POST',
        headers: buildHeaders('primary'),
        body: requestBody,
        timeoutMs,
        logger: this.logger,
      });

      if (response.status === 401 || response.status === 403) {
        response = await simpleHttpRequest(url, {
          method: 'POST',
          headers: buildHeaders('fallback'),
          body: requestBody,
          timeoutMs,
          logger: this.logger,
        });
      }

      const latencyMs = Date.now() - startedAt;
      if (response.status >= 200 && response.status < 300) {
        this.logger?.info(`Connection test OK (${response.status}) in ${latencyMs}ms`);
        return {
          ok: true,
          latencyMs,
          message: `Connected (${response.status}) in ${latencyMs}ms · ${url}`,
        };
      }
      const errText = response.bodyText.slice(0, 260);
      this.logger?.warn(`Connection test failed: HTTP ${response.status} (${url})`);
      return {
        ok: false,
        latencyMs,
        message: `HTTP ${response.status} (${url}): ${errText || response.statusText}`,
      };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      const msg = error instanceof Error ? error.message : String(error);
      const proxySupport = vscode.workspace?.getConfiguration?.('http')?.get<string>('proxySupport');
      const hint =
        msg.includes('while connecting to ') && proxySupport === 'override'
          ? ' (Detected VS Code http.proxySupport="override" blocking socket creation; set http.proxySupport to "off" in VS Code Settings and reload the window.)'
          : '';
      this.logger?.error(`Connection test error for ${url}`, error);
      return { ok: false, latencyMs, message: `Connection failed: ${msg}${hint}` };
    }
  }
}
