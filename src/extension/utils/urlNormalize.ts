import type { ProtocolType } from '../../shared/types.js';

/**
 * Normalizes a user-configured Anthropic base URL into the exact endpoint for /v1/messages or /v1/models.
 */
export function normalizeAnthropicEndpoint(baseUrl: string, pathname: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const cleanPath = pathname.startsWith('/') ? pathname : `/${pathname}`;

  if (trimmed.endsWith('/v1/messages')) {
    if (cleanPath === '/v1/messages') {
      return trimmed;
    }
    if (cleanPath.startsWith('/v1/messages/')) {
      return `${trimmed}${cleanPath.slice('/v1/messages'.length)}`;
    }
    return `${trimmed.slice(0, -'/v1/messages'.length)}${cleanPath}`;
  }

  if (trimmed.endsWith('/v1')) {
    if (cleanPath.startsWith('/v1/')) {
      return `${trimmed}${cleanPath.slice('/v1'.length)}`;
    }
    return `${trimmed}${cleanPath}`;
  }

  return `${trimmed}${cleanPath}`;
}

export function normalizeAnthropicMessagesUrl(baseUrl: string): string {
  return normalizeAnthropicEndpoint(baseUrl, '/v1/messages');
}

/**
 * Normalizes a base URL for @anthropic-ai/sdk (which automatically appends `/v1/messages`).
 */
export function normalizeAnthropicBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/v1/messages')) {
    return trimmed.slice(0, -'/v1/messages'.length);
  }
  if (trimmed.endsWith('/v1')) {
    return trimmed.slice(0, -'/v1'.length);
  }
  return trimmed;
}

/**
 * Normalizes a user-configured OpenAI-compatible base URL with a sub-path such as
 * `/chat/completions`, `/responses`, or `/models`.
 */
export function normalizeOpenAiEndpoint(baseUrl: string, subPath: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
  const normalizedSub = cleanSub.startsWith('/v1/') ? cleanSub.slice(3) : cleanSub;

  const knownSuffixes = ['/chat/completions', '/responses', '/models'];
  for (const suffix of knownSuffixes) {
    if (trimmed.endsWith(suffix)) {
      return `${trimmed.slice(0, -suffix.length)}${normalizedSub}`;
    }
  }

  if (trimmed.endsWith('/v1') || /\/v\d+(beta)?$/i.test(trimmed)) {
    return `${trimmed}${normalizedSub}`;
  }

  return `${trimmed}/v1${normalizedSub}`;
}

/**
 * Normalizes a base URL for the OpenAI SDK (which appends `/chat/completions` or `/responses`).
 */
export function normalizeOpenAiBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const knownSuffixes = ['/chat/completions', '/responses', '/models'];
  for (const suffix of knownSuffixes) {
    if (trimmed.endsWith(suffix)) {
      return trimmed.slice(0, -suffix.length);
    }
  }
  if (trimmed.endsWith('/v1') || /\/v\d+(beta)?$/i.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}/v1`;
}

export function normalizeOpenAiChatUrl(baseUrl: string): string {
  return normalizeOpenAiEndpoint(baseUrl, '/chat/completions');
}

export function normalizeOpenAiResponsesUrl(baseUrl: string): string {
  return normalizeOpenAiEndpoint(baseUrl, '/responses');
}

/**
 * Normalizes a Google Gemini REST API base URL (defaulting to /v1beta).
 */
export function normalizeGoogleGeminiEndpoint(baseUrl: string, subPath: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;

  if (/\/v1(beta|alpha)?$/i.test(trimmed)) {
    if (/^\/v1(beta|alpha)?\//i.test(cleanSub)) {
      return `${trimmed}${cleanSub.replace(/^\/v1(beta|alpha)?/i, '')}`;
    }
    return `${trimmed}${cleanSub}`;
  }

  if (/^\/v1(beta|alpha)?\//i.test(cleanSub)) {
    return `${trimmed}${cleanSub}`;
  }

  return `${trimmed}/v1beta${cleanSub}`;
}

/**
 * Normalizes a base URL for @google/genai (with apiVersion: "").
 */
export function normalizeGoogleGeminiBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (/\/v1(beta|alpha)?$/i.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}/v1beta`;
}

export function normalizeModelsListUrl(baseUrl: string, protocol?: ProtocolType): string {
  if (protocol === 'openai-chat' || protocol === 'openai-responses' || protocol === 'oauth-chatgpt') {
    return normalizeOpenAiEndpoint(baseUrl, '/models');
  }
  if (protocol === 'google-gemini' || protocol === 'oauth-gemini') {
    return normalizeGoogleGeminiEndpoint(baseUrl, '/models');
  }
  return normalizeAnthropicEndpoint(baseUrl, '/v1/models');
}
