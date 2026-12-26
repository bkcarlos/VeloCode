import { planPayload } from './ChatGPTResponses.js';
import type { Api, Model, SimpleStreamOptions } from '@mariozechner/pi-ai';
import { inferSupportsVision } from '../../shared/images.js';
import { isOAuth, oauthDefaults } from '../../shared/oauth.js';
import { inferSupportsReasoning } from '../../shared/thinkingIntent.js';
import type { ModelProfile } from '../../shared/types.js';
import type { DirectFetchScopeOptions } from '../utils/httpClient.js';
import { inferModelContextWindow } from './ContextCompactor.js';
import {
  normalizeAnthropicBaseUrl,
  normalizeGoogleGeminiBaseUrl,
  normalizeOpenAiBaseUrl,
} from '../utils/urlNormalize.js';

export function modelStreamOptions(profile: ModelProfile): SimpleStreamOptions {
  switch (profile.protocol) {
    case 'oauth-chatgpt':
      return { transport: 'sse', maxRetries: 0, onPayload: planPayload };
    case 'openai-chat':
    case 'openai-responses':
      // Pi otherwise inserts model.maxTokens. Zero omits the optional limit on the wire.
      return { transport: 'sse', maxRetries: 0, maxTokens: 0 };
    case 'anthropic':
      return { transport: 'sse', maxRetries: 0 };
    default:
      return { transport: 'sse' };
  }
}

export function modelFetchScope(profile: ModelProfile, accessToken?: string): DirectFetchScopeOptions {
  return {
    planAccessToken: profile.protocol === 'oauth-chatgpt' ? accessToken : undefined,
    oauth: isOAuth(profile.protocol) ? profile.protocol : undefined,
    allowAnthropicBearerFallback: profile.protocol === 'anthropic',
    connectTimeoutMs: profile.timeoutMs ?? 45_000,
  };
}

function getHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Maps a VeloCode ModelProfile into a Pi AI Model calling the configured upstream directly
 * over VeloCode's scoped Direct-TLS transport (`directFetch`).
 */
export function buildPiModel(profile: ModelProfile): Model<Api> {
  const host = getHostname(profile.baseUrl);
  const common = {
    id: profile.modelId,
    name: profile.modelId,
    reasoning: inferSupportsReasoning(profile.modelId),
    input: (inferSupportsVision(profile.modelId) ? ['text', 'image'] : ['text']) as ('text' | 'image')[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: inferModelContextWindow(profile.modelId),
    maxTokens: 16_384,
    headers: profile.customHeaders ? { ...profile.customHeaders } : undefined,
  };

  switch (profile.protocol) {
    case 'oauth-chatgpt':
      return {
        ...common, api: 'openai-responses', provider: 'openai',
        baseUrl: oauthDefaults[profile.protocol].baseUrl, headers: undefined,
        compat: { sendSessionIdHeader: false, supportsLongCacheRetention: false },
      };
    case 'oauth-gemini':
      return {
        ...common, api: 'google-generative-ai', provider: 'google',
        baseUrl: oauthDefaults[profile.protocol].baseUrl,
      };
    case 'openai-chat': {
      const isOfficialOpenAi = host === 'api.openai.com';
      return {
        ...common,
        api: 'openai-completions',
        provider: 'openai',
        baseUrl: normalizeOpenAiBaseUrl(profile.baseUrl),
        compat: isOfficialOpenAi
          ? undefined
          : {
              supportsStore: false,
              supportsDeveloperRole: false,
              supportsReasoningEffort: common.reasoning,
              supportsUsageInStreaming: true,
              maxTokensField: 'max_tokens',
              supportsStrictMode: false,
              supportsLongCacheRetention: false,
            },
      };
    }

    case 'openai-responses': {
      const isOfficialOpenAi = host === 'api.openai.com';
      return {
        ...common,
        api: 'openai-responses',
        provider: 'openai',
        baseUrl: normalizeOpenAiBaseUrl(profile.baseUrl),
        compat: isOfficialOpenAi
          ? undefined
          : {
              sendSessionIdHeader: false,
              supportsLongCacheRetention: false,
            },
      };
    }

    case 'google-gemini': {
      return {
        ...common,
        api: 'google-generative-ai',
        provider: 'google',
        baseUrl: normalizeGoogleGeminiBaseUrl(profile.baseUrl),
      };
    }

    case 'anthropic':
    default: {
      const isOfficialAnthropic = host === 'api.anthropic.com';
      return {
        ...common,
        api: 'anthropic-messages',
        provider: 'anthropic',
        baseUrl: normalizeAnthropicBaseUrl(profile.baseUrl),
        compat: isOfficialAnthropic
          ? undefined
          : {
              supportsEagerToolInputStreaming: false,
              supportsLongCacheRetention: false,
            },
      };
    }
  }
}
