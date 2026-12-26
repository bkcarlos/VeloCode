import type { ModelProfilePublic, ProtocolType } from './types.js';

export const oauthDefaults = {
  'oauth-chatgpt': { baseUrl: 'https://api.openai.com/v1', modelId: '' },
  'oauth-gemini': { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', modelId: 'gemini-flash-latest' },
} as const;

export type OAuthProtocol = keyof typeof oauthDefaults;

export function isOAuth(protocol: ProtocolType): protocol is OAuthProtocol {
  return protocol === 'oauth-gemini' || protocol === 'oauth-chatgpt';
}

export function canUseProfile(profile?: ModelProfilePublic | null): boolean {
  return Boolean(profile && (profile.protocol === 'oauth-chatgpt'
    ? profile.signedIn && profile.planEnabled
    : profile.hasApiKey || profile.signedIn));
}
