import type { Directive } from 'vue';
import type { PathCheckResult } from '@shared/types';
import { extractPathCandidates } from '@shared/pathLinks';
import { rpc } from '../bridge/vscodeApi';

/**
 * `v-path-links`: scans rendered text (Markdown, inline code, code blocks, tool output) for
 * workspace path candidates, validates them in one batched `ide:checkPaths` round-trip and
 * turns only existing paths into clickable links (REQ-07). Non-existent example paths stay plain text.
 */

const POSITIVE_TTL_MS = 60_000;
const NEGATIVE_TTL_MS = 5_000;

interface CacheEntry {
  result: PathCheckResult;
  at: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<void>>();
let pendingPaths = new Set<string>();
let pendingWaiters: Array<() => void> = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function cached(p: string): PathCheckResult | undefined {
  const entry = cache.get(p);
  if (!entry) return undefined;
  const ttl = entry.result.exists ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
  if (Date.now() - entry.at > ttl) {
    cache.delete(p);
    return undefined;
  }
  return entry.result;
}

async function flush(): Promise<void> {
  flushTimer = null;
  const batch = Array.from(pendingPaths);
  const waiters = pendingWaiters;
  pendingPaths = new Set();
  pendingWaiters = [];
  if (batch.length === 0) {
    waiters.forEach((w) => w());
    return;
  }
  try {
    const { results } = await rpc('ide:checkPaths', { paths: batch });
    const now = Date.now();
    for (const p of batch) {
      cache.set(p, { result: results[p] ?? { exists: false, isDirectory: false }, at: now });
    }
  } catch {
    const now = Date.now();
    for (const p of batch) cache.set(p, { result: { exists: false, isDirectory: false }, at: now });
  } finally {
    for (const p of batch) inflight.delete(p);
    waiters.forEach((w) => w());
  }
}

/** Batched existence check (debounced ~40ms across all components). */
export function checkPaths(paths: string[]): Promise<void> {
  const missing = paths.filter((p) => !cached(p) && !inflight.has(p));
  const waits = paths.map((p) => inflight.get(p)).filter((x): x is Promise<void> => Boolean(x));
  if (missing.length === 0) return Promise.all(waits).then(() => undefined);
  const promise = new Promise<void>((resolve) => {
    pendingWaiters.push(resolve);
  });
  for (const p of missing) {
    pendingPaths.add(p);
    inflight.set(p, promise);
  }
  if (!flushTimer) flushTimer = setTimeout(() => void flush(), 40);
  return Promise.all([promise, ...waits]).then(() => undefined);
}

export function getCachedPathResult(p: string): PathCheckResult | undefined {
  return cached(p);
}

const SKIP_SELECTOR = 'a, button, textarea, input, .vc-path-candidate, .vc-code-header, [data-no-path-links]';

function wrapCandidates(root: HTMLElement): HTMLElement[] {
  const created: HTMLElement[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const text = node.nodeValue ?? '';
      if (text.length < 3 || !/[\\/.]/.test(text)) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent || parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);

  for (const node of nodes) {
    const text = node.nodeValue ?? '';
    const candidates = extractPathCandidates(text);
    if (candidates.length === 0) continue;
    const frag = document.createDocumentFragment();
    let cursor = 0;
    for (const c of candidates) {
      if (c.start > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, c.start)));
      const span = document.createElement('span');
      span.className = 'vc-path-candidate';
      span.textContent = c.raw;
      span.dataset.path = c.path;
      if (c.line) span.dataset.line = String(c.line);
      if (c.column) span.dataset.column = String(c.column);
      if (c.endLine) span.dataset.endLine = String(c.endLine);
      frag.appendChild(span);
      created.push(span);
      cursor = c.end;
    }
    if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)));
    node.parentNode?.replaceChild(frag, node);
  }
  return created;
}

function applyResult(span: HTMLElement, result: PathCheckResult | undefined): void {
  if (!result?.exists) return;
  span.classList.add('vc-path-link');
  if (result.isDirectory) span.classList.add('vc-path-dir');
  span.setAttribute('role', 'link');
  span.tabIndex = 0;
  const loc = span.dataset.line ? `:${span.dataset.line}` : '';
  span.title = `${result.relativePath ?? span.dataset.path}${loc}\nClick to open · ⌘/Ctrl+Click to open to the side`;
}

async function processElement(el: HTMLElement): Promise<void> {
  const spans = wrapCandidates(el);
  const unresolved = Array.from(el.querySelectorAll<HTMLElement>('.vc-path-candidate:not(.vc-path-link)'));
  const all = Array.from(new Set([...spans, ...unresolved]));
  if (all.length === 0) return;
  const paths = Array.from(new Set(all.map((s) => s.dataset.path!).filter(Boolean)));
  for (const s of all) applyResult(s, cached(s.dataset.path!));
  const toCheck = paths.filter((p) => !cached(p));
  if (toCheck.length === 0) return;
  await checkPaths(toCheck);
  for (const s of all) {
    if (s.isConnected) applyResult(s, cached(s.dataset.path!));
  }
}

export async function openPathLink(span: HTMLElement, split: boolean): Promise<void> {
  const p = span.dataset.path;
  if (!p) return;
  try {
    await rpc('ide:openFile', {
      path: p,
      line: span.dataset.line ? Number(span.dataset.line) : undefined,
      column: span.dataset.column ? Number(span.dataset.column) : undefined,
      endLine: span.dataset.endLine ? Number(span.dataset.endLine) : undefined,
      split,
    });
  } catch {
    // ignore
  }
}

interface PathLinkHost extends HTMLElement {
  __vcPathLinks?: {
    onClick: (e: MouseEvent) => void;
    onKey: (e: KeyboardEvent) => void;
    raf: number | null;
  };
}

function schedule(el: PathLinkHost): void {
  const state = el.__vcPathLinks;
  if (!state || state.raf !== null) return;
  state.raf = requestAnimationFrame(() => {
    state.raf = null;
    void processElement(el);
  });
}

export const vPathLinks: Directive<HTMLElement> = {
  mounted(el) {
    const host = el as PathLinkHost;
    const onClick = (e: MouseEvent) => {
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('.vc-path-link');
      if (!target || !host.contains(target)) return;
      e.preventDefault();
      e.stopPropagation();
      void openPathLink(target, e.metaKey || e.ctrlKey);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter') return;
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('.vc-path-link');
      if (!target) return;
      e.preventDefault();
      void openPathLink(target, e.metaKey || e.ctrlKey);
    };
    host.__vcPathLinks = { onClick, onKey, raf: null };
    host.addEventListener('click', onClick);
    host.addEventListener('keydown', onKey);
    schedule(host);
  },
  updated(el) {
    schedule(el as PathLinkHost);
  },
  beforeUnmount(el) {
    const host = el as PathLinkHost;
    const state = host.__vcPathLinks;
    if (!state) return;
    host.removeEventListener('click', state.onClick);
    host.removeEventListener('keydown', state.onKey);
    if (state.raf !== null) cancelAnimationFrame(state.raf);
    delete host.__vcPathLinks;
  },
};
