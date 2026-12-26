import * as net from 'node:net';
import { simpleHttpRequest, type SimpleHttpRequestOptions, type SimpleHttpResponse } from './httpClient.js';

export type WebHttpFetcher = (
  url: string,
  options: SimpleHttpRequestOptions,
) => Promise<SimpleHttpResponse>;

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface WebFetchResult {
  url: string;
  status: number;
  title?: string;
  contentType: string;
  text: string;
  truncated: boolean;
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (compatible; VeloCode/0.3; +https://github.com/bkcarlos/VeloCode)';

function isPrivateOrLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) {
    return true;
  }
  const ipVersion = net.isIP(lower);
  if (ipVersion === 4) {
    const parts = lower.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  }
  if (ipVersion === 6) {
    if (lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true;
    }
  }
  return false;
}

export function validatePublicHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Only http:// and https:// URLs are supported (got ${parsed.protocol}).`);
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error(`Refusing to fetch private/loopback address: ${parsed.hostname}`);
  }
  return parsed;
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

/**
 * Strips scripts/styles/markup from HTML and returns clean readable text + page title.
 */
export function htmlToCleanText(html: string): { title?: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : undefined;

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|canvas|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(h[1-6])[^>]*>([\s\S]*?)<\/\1>/gi, '\n\n## $2\n\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/?(p|div|section|article|main|header|footer|tr|blockquote|pre|br|hr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, text };
}

export function parseDuckDuckGoHtml(html: string, maxResults = 8): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const blocks = html.split(/class="[^"]*\bresult\b[^"]*"/);

  for (let i = 1; i < blocks.length && results.length < maxResults; i++) {
    const block = blocks[i];
    const linkMatch =
      /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ??
      /<a[^>]*href="([^"]+)"[^>]*class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkMatch) continue;

    let href = decodeHtmlEntities(linkMatch[1]).trim();
    if (href.startsWith('//')) href = `https:${href}`;
    // Unwrap DuckDuckGo redirect `uddg=` param
    try {
      const parsed = new URL(href, 'https://duckduckgo.com');
      const uddg = parsed.searchParams.get('uddg');
      if (uddg) href = uddg;
    } catch {
      // keep href as-is
    }
    if (!/^https?:\/\//i.test(href)) continue;

    const title = decodeHtmlEntities(linkMatch[2].replace(/<[^>]+>/g, ''))
      .replace(/\s+/g, ' ')
      .trim();
    if (!title) continue;

    const snipMatch =
      /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ??
      /<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
    const snippet = snipMatch
      ? decodeHtmlEntities(snipMatch[1].replace(/<[^>]+>/g, ''))
          .replace(/\s+/g, ' ')
          .trim()
      : '';

    results.push({ title, url: href, snippet });
  }

  return results;
}

export async function fetchWebPage(
  rawUrl: string,
  opts: { maxChars?: number; timeoutMs?: number; signal?: AbortSignal; fetcher?: WebHttpFetcher } = {},
): Promise<WebFetchResult> {
  const parsed = validatePublicHttpUrl(rawUrl);
  const fetcher = opts.fetcher ?? simpleHttpRequest;
  const maxChars = Math.max(500, Math.min(40_000, Math.floor(opts.maxChars ?? 16_000)));

  const res = await fetcher(parsed.toString(), {
    method: 'GET',
    headers: {
      'User-Agent': DEFAULT_USER_AGENT,
      Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5',
    },
    timeoutMs: opts.timeoutMs ?? 20_000,
    maxRedirects: 5,
    signal: opts.signal,
  });

  if (res.status >= 400) {
    throw new Error(`HTTP ${res.status} ${res.statusText} fetching ${parsed.toString()}`);
  }

  const ctHeader = String(res.headers['content-type'] ?? 'text/plain').toLowerCase();
  let title: string | undefined;
  let cleanedText: string;

  if (ctHeader.includes('text/html') || /^\s*<!doctype\s+html|<html[\s>]/i.test(res.bodyText)) {
    const extracted = htmlToCleanText(res.bodyText);
    title = extracted.title;
    cleanedText = extracted.text;
  } else {
    cleanedText = res.bodyText.trim();
  }

  const truncated = cleanedText.length > maxChars;
  const text = truncated ? `${cleanedText.slice(0, maxChars)}\n\n... [truncated]` : cleanedText;

  return {
    url: parsed.toString(),
    status: res.status,
    title,
    contentType: ctHeader.split(';')[0].trim(),
    text,
    truncated,
  };
}

export async function searchWeb(
  query: string,
  opts: { maxResults?: number; timeoutMs?: number; signal?: AbortSignal; fetcher?: WebHttpFetcher } = {},
): Promise<WebSearchResultItem[]> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return [];
  const maxResults = Math.max(1, Math.min(15, Math.floor(opts.maxResults ?? 6)));
  const fetcher = opts.fetcher ?? simpleHttpRequest;
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`;

  const res = await fetcher(url, {
    method: 'GET',
    headers: {
      'User-Agent': DEFAULT_USER_AGENT,
      Accept: 'text/html',
    },
    timeoutMs: opts.timeoutMs ?? 20_000,
    maxRedirects: 3,
    signal: opts.signal,
  });

  if (res.status >= 400) {
    throw new Error(`Web search failed with HTTP ${res.status} ${res.statusText}`);
  }

  return parseDuckDuckGoHtml(res.bodyText, maxResults);
}
