import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  SessionDetail,
  SessionSearchResult,
  SessionSearchSnippet,
  SessionSummary,
} from '../../shared/types.js';

interface IndexedChunk {
  messageId?: string;
  role: 'user' | 'assistant' | 'tool' | 'title';
  text: string;
}

interface IndexedSessionDoc {
  key: string; // `${workspaceKey}:${sessionId}`
  summary: SessionSummary;
  chunks: IndexedChunk[];
}

interface PersistedIndexFile {
  version: 1;
  docs: IndexedSessionDoc[];
}

const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const ASCII_TOKEN_RE = /[a-z0-9_./:-]{2,}/gi;
const SUB_TOKEN_RE = /[a-z0-9]{2,}/gi;
const MAX_CHUNK_CHARS = 4000;
const MAX_CHUNKS_PER_SESSION = 600;

/**
 * Tokenizes mixed English/code/path/error-stack/CJK text into normalized lookup tokens.
 * Keeps both compound code identifiers (e.g. `err_conn_refused`, `src/auth.ts`) and split sub-tokens
 * (`conn`, `refused`, `auth`) plus CJK unigrams & bigrams for instant prefix/substring recall.
 */
export function tokenizeSearchText(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const tokens: string[] = [];

  // 1. ASCII / code / path / error identifiers
  let m: RegExpExecArray | null;
  ASCII_TOKEN_RE.lastIndex = 0;
  while ((m = ASCII_TOKEN_RE.exec(lower)) !== null) {
    const raw = m[0].replace(/^[:./-]+|[:./-]+$/g, '');
    if (raw.length < 2) continue;
    tokens.push(raw);
    if (raw.includes('_') || raw.includes('/') || raw.includes('.') || raw.includes('-') || raw.includes(':')) {
      SUB_TOKEN_RE.lastIndex = 0;
      let sm: RegExpExecArray | null;
      while ((sm = SUB_TOKEN_RE.exec(raw)) !== null) {
        if (sm[0] !== raw && sm[0].length >= 2) {
          tokens.push(sm[0]);
        }
      }
    }
  }

  // 2. CamelCase splits from original casing (e.g. SessionManager -> session, manager)
  const camelMatches = text.match(/[A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|\b)/g);
  if (camelMatches) {
    for (const part of camelMatches) {
      if (part.length >= 2) {
        tokens.push(part.toLowerCase());
      }
    }
  }

  // 3. CJK runs -> unigrams + bigrams
  let run = '';
  const flushRun = () => {
    if (!run) return;
    for (let i = 0; i < run.length; i++) {
      tokens.push(run[i]);
      if (i + 1 < run.length) {
        tokens.push(run.slice(i, i + 2));
      }
    }
    run = '';
  };
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i];
    if (CJK_RE.test(ch)) {
      run += ch;
    } else if (run) {
      flushRun();
    }
  }
  flushRun();

  return tokens;
}

export function extractQueryTerms(query: string): string[] {
  const raw = query.trim().toLowerCase();
  if (!raw) return [];
  const pieces = raw.split(/\s+/).filter(Boolean);
  const terms = new Set<string>();
  for (const p of pieces) {
    if (p.length >= 2 || CJK_RE.test(p)) {
      terms.add(p);
    }
    for (const tok of tokenizeSearchText(p)) {
      terms.add(tok);
    }
  }
  return Array.from(terms);
}

function docKey(workspaceKey: string, sessionId: string): string {
  return `${workspaceKey}:${sessionId}`;
}

export function extractSessionChunks(detail: SessionDetail): IndexedChunk[] {
  const chunks: IndexedChunk[] = [];
  const titleParts = [detail.title, detail.gitBranch, detail.workspaceName].filter(Boolean).join(' ');
  if (titleParts) {
    chunks.push({ role: 'title', text: titleParts });
  }

  for (const msg of detail.messages) {
    if (chunks.length >= MAX_CHUNKS_PER_SESSION) break;
    if (msg.role !== 'system' && msg.content?.trim()) {
      chunks.push({
        messageId: msg.id,
        role: msg.role,
        text: msg.content.slice(0, MAX_CHUNK_CHARS),
      });
    }
    if (msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        if (chunks.length >= MAX_CHUNKS_PER_SESSION) break;
        const parts: string[] = [tc.toolName];
        const fp = tc.input?.file_path ?? tc.input?.path;
        if (typeof fp === 'string') parts.push(fp);
        if (typeof tc.input?.command === 'string') parts.push(tc.input.command);
        if (typeof tc.input?.pattern === 'string') parts.push(tc.input.pattern);
        if (tc.resultPreview) parts.push(tc.resultPreview.slice(0, 1200));
        const text = parts.join(' ').trim();
        if (text) {
          chunks.push({ messageId: msg.id, role: 'tool', text: text.slice(0, MAX_CHUNK_CHARS) });
        }
      }
    }
    if (msg.fileChanges?.length) {
      const files = msg.fileChanges.map((f) => f.relativePath).join(' ');
      if (files && chunks.length < MAX_CHUNKS_PER_SESSION) {
        chunks.push({ messageId: msg.id, role: 'tool', text: files.slice(0, MAX_CHUNK_CHARS) });
      }
    }
  }

  return chunks;
}

function buildSnippet(
  chunk: IndexedChunk,
  rawQueryTerms: string[],
): SessionSearchSnippet | null {
  const lower = chunk.text.toLowerCase();
  let firstHit = -1;
  for (const term of rawQueryTerms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (firstHit < 0 || idx < firstHit)) {
      firstHit = idx;
    }
  }
  if (firstHit < 0) return null;

  const start = Math.max(0, firstHit - 60);
  const end = Math.min(chunk.text.length, firstHit + 160);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < chunk.text.length ? '…' : '';
  const slice = chunk.text.slice(start, end).replace(/\s+/g, ' ');
  const text = `${prefix}${slice}${suffix}`;
  const lowerOut = text.toLowerCase();

  // Compute non-overlapping highlight ranges for all query terms inside the rendered snippet
  const ranges: Array<[number, number]> = [];
  for (const term of rawQueryTerms) {
    if (!term) continue;
    let pos = 0;
    while (pos < lowerOut.length) {
      const found = lowerOut.indexOf(term, pos);
      if (found < 0) break;
      ranges.push([found, found + term.length]);
      pos = found + term.length;
      if (ranges.length >= 12) break;
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of ranges) {
    const last = merged[merged.length - 1];
    if (!last || s > last[1]) {
      merged.push([s, e]);
    } else if (e > last[1]) {
      last[1] = e;
    }
  }

  return {
    messageId: chunk.messageId,
    role: chunk.role,
    text,
    highlights: merged,
  };
}

/**
 * Pure-TS incremental inverted index persisted to disk (zero native binaries).
 * Supports millisecond full-text search across 10k+ messages, errors, file paths, and CJK text.
 */
export class SessionSearchIndex {
  private readonly indexPath: string;
  private loaded = false;
  private dirty = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly docs = new Map<string, IndexedSessionDoc>();
  /** token -> (docKey -> termFreq) */
  private readonly postings = new Map<string, Map<string, number>>();
  /** docKey -> set of tokens currently indexed for fast incremental removal/update */
  private readonly docTokens = new Map<string, string[]>();

  constructor(baseDir: string) {
    this.indexPath = path.join(baseDir, 'search-index.v1.json');
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await fs.readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw) as PersistedIndexFile;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.docs)) {
        for (const doc of parsed.docs) {
          this.addDocInternal(doc);
        }
      }
    } catch {
      // Fresh index
    }
  }

  hasFresh(workspaceKey: string, sessionId: string, updatedAt: number): boolean {
    const existing = this.docs.get(docKey(workspaceKey, sessionId));
    return Boolean(existing && existing.summary.updatedAt === updatedAt);
  }

  indexSession(detail: SessionDetail, summary: SessionSummary): void {
    const key = docKey(summary.workspaceKey, summary.id);
    this.removeDocInternal(key);
    const doc: IndexedSessionDoc = {
      key,
      summary: { ...summary },
      chunks: extractSessionChunks(detail),
    };
    this.addDocInternal(doc);
    this.schedulePersist();
  }

  updateSummary(summary: SessionSummary): void {
    const key = docKey(summary.workspaceKey, summary.id);
    const existing = this.docs.get(key);
    if (!existing) return;
    const titleChanged =
      existing.summary.title !== summary.title ||
      existing.summary.gitBranch !== summary.gitBranch ||
      existing.summary.workspaceName !== summary.workspaceName;
    existing.summary = { ...summary };
    if (titleChanged) {
      const chunks = existing.chunks.filter((c) => c.role !== 'title');
      const titleText = [summary.title, summary.gitBranch, summary.workspaceName].filter(Boolean).join(' ');
      if (titleText) chunks.unshift({ role: 'title', text: titleText });
      this.removeDocInternal(key);
      this.addDocInternal({ key, summary: { ...summary }, chunks });
    }
    this.schedulePersist();
  }

  removeSession(workspaceKey: string, sessionId: string): void {
    const key = docKey(workspaceKey, sessionId);
    if (this.removeDocInternal(key)) {
      this.schedulePersist();
    }
  }

  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.dirty) return;
    this.dirty = false;
    try {
      await fs.mkdir(path.dirname(this.indexPath), { recursive: true });
      const payload: PersistedIndexFile = {
        version: 1,
        docs: Array.from(this.docs.values()),
      };
      const tmp = `${this.indexPath}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(payload), 'utf8');
      await fs.rename(tmp, this.indexPath);
    } catch {
      // Best-effort persistence
    }
  }

  search(
    query: string,
    opts: {
      workspaceKey?: string;
      includeArchived?: boolean;
      excludeId?: string;
      limit?: number;
    } = {},
  ): SessionSearchResult[] {
    const rawTrimmed = query.trim().toLowerCase();
    if (!rawTrimmed) return [];

    const limit = Math.max(1, Math.min(50, opts.limit ?? 20));
    const queryTokens = extractQueryTerms(rawTrimmed);
    const rawParts = rawTrimmed.split(/\s+/).filter(Boolean);
    if (queryTokens.length === 0 && rawParts.length === 0) return [];

    const candidateScores = new Map<string, number>();

    // Fast O(matching docs) lookup via inverted posting lists
    for (const tok of queryTokens) {
      const posting = this.postings.get(tok);
      if (!posting) continue;
      // Rare terms get higher IDF weight
      const idf = Math.log(1 + this.docs.size / (1 + posting.size)) + 1;
      for (const [key, tf] of posting.entries()) {
        candidateScores.set(key, (candidateScores.get(key) ?? 0) + (1 + Math.log(1 + tf)) * idf);
      }
    }

    // Substring fallback only when inverted index yielded too few hits (e.g. mid-word substring like "ConnRef")
    if (candidateScores.size === 0 && rawParts.length > 0) {
      for (const [key, doc] of this.docs.entries()) {
        if (opts.workspaceKey && doc.summary.workspaceKey !== opts.workspaceKey) continue;
        if (!opts.includeArchived && doc.summary.archived) continue;
        if (opts.excludeId && doc.summary.id === opts.excludeId) continue;
        let hit = 0;
        for (const ch of doc.chunks) {
          const lower = ch.text.toLowerCase();
          for (const p of rawParts) {
            if (lower.includes(p)) hit += ch.role === 'title' ? 3 : 1;
          }
          if (hit >= 5) break;
        }
        if (hit > 0) candidateScores.set(key, hit);
      }
    }

    const results: SessionSearchResult[] = [];
    const highlightTerms = rawParts.length > 0 ? rawParts : queryTokens;

    for (const [key, baseScore] of candidateScores.entries()) {
      const doc = this.docs.get(key);
      if (!doc) continue;
      if (opts.workspaceKey && doc.summary.workspaceKey !== opts.workspaceKey) continue;
      if (!opts.includeArchived && doc.summary.archived) continue;
      if (opts.excludeId && doc.summary.id === opts.excludeId) continue;

      let score = baseScore;
      const titleLower = doc.summary.title.toLowerCase();
      if (titleLower.includes(rawTrimmed)) {
        score += 8;
      } else {
        for (const p of rawParts) {
          if (titleLower.includes(p)) score += 3;
        }
      }

      const snippets: SessionSearchSnippet[] = [];
      let exactPhraseMatched = false;

      for (const chunk of doc.chunks) {
        if (!exactPhraseMatched && chunk.text.toLowerCase().includes(rawTrimmed)) {
          score += 5;
          exactPhraseMatched = true;
        }
        if (chunk.role === 'title') continue;
        if (snippets.length < 3) {
          const snip = buildSnippet(chunk, highlightTerms);
          if (snip) snippets.push(snip);
        }
        if (exactPhraseMatched && snippets.length >= 3) break;
      }

      results.push({
        session: doc.summary,
        score,
        snippets,
      });
    }

    return results
      .sort((a, b) => b.score - a.score || b.session.updatedAt - a.session.updatedAt)
      .slice(0, limit);
  }

  private addDocInternal(doc: IndexedSessionDoc): void {
    this.docs.set(doc.key, doc);
    const freq = new Map<string, number>();

    for (const chunk of doc.chunks) {
      const weight = chunk.role === 'title' ? 3 : 1;
      for (const tok of tokenizeSearchText(chunk.text)) {
        freq.set(tok, (freq.get(tok) ?? 0) + weight);
      }
    }

    const keys: string[] = [];
    for (const [tok, count] of freq.entries()) {
      keys.push(tok);
      let posting = this.postings.get(tok);
      if (!posting) {
        posting = new Map<string, number>();
        this.postings.set(tok, posting);
      }
      posting.set(doc.key, count);
    }
    this.docTokens.set(doc.key, keys);
  }

  private removeDocInternal(key: string): boolean {
    if (!this.docs.has(key)) return false;
    this.docs.delete(key);
    const tokens = this.docTokens.get(key);
    if (tokens) {
      for (const tok of tokens) {
        const posting = this.postings.get(tok);
        if (posting) {
          posting.delete(key);
          if (posting.size === 0) {
            this.postings.delete(tok);
          }
        }
      }
      this.docTokens.delete(key);
    }
    return true;
  }

  private schedulePersist(): void {
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flush();
    }, 400);
  }
}
