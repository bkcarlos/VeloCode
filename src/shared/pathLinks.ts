/**
 * Workspace file-path candidate extraction for clickable links in chat (REQ-07).
 *
 * Recognizes relative/absolute paths with optional location suffixes:
 *   src/a.ts:42 · a.ts:42:15 · a.ts:42-60 · a.ts#L42-L60 · a.ts(42,15) · ./x/y.js · /abs/p.ts · C:\p\q.ts
 * Candidates are only *potential* paths; existence is validated by the extension host
 * (`ide:checkPaths`) before anything is rendered as clickable.
 */

export interface PathCandidate {
  /** Exact matched text (path + location suffix) */
  raw: string;
  /** Path portion only (as written) */
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
  /** Offsets within the scanned text */
  start: number;
  end: number;
}

// Path body: optional root prefix + segments; location suffix variants captured separately.
const PATH_RE =
  /(?<![\w\p{L}\p{M}\p{N}/\\.:@$#%&=?~-])((?:(?<=["'`])(?:[A-Za-z]:)?[\w\p{L}\p{M}\p{N}@+./\\ -]{1,400}(?=["'`:]|#L\d)|(?:[A-Za-z]:[\\/]|~\/|\.{1,2}[\\/]|\/)?(?:[\w\p{L}\p{M}\p{N}@+\-.]+[\\/])*[\w\p{L}\p{M}\p{N}@+\-.]*[\w\p{L}\p{M}\p{N}@+\-]))(?::(\d+)(?::(\d+))?(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?|\((\d+)(?:,\s?(\d+))?\))?/gu;

const EXT_RE = /\.[A-Za-z][A-Za-z0-9_-]{0,11}$/;
const VERSION_RE = /^v?\d+(?:\.\d+)+$/;
const KNOWN_EXTENSIONLESS = /(^|[\\/])(Dockerfile|Makefile|LICENSE|README|Gemfile|Procfile|Rakefile|Jenkinsfile)$/;

function toInt(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function isPlausiblePath(p: string): boolean {
  if (p.length < 3 || p.length > 400) return false;
  if (VERSION_RE.test(p)) return false;
  // '@' is only valid at a segment start (e.g. node_modules/@scope/pkg); otherwise it's an email
  if (/[^\\/]@/.test(p)) return false;
  if (/^\d/.test(p) && !/[\\/]/.test(p)) return false;
  const hasSep = /[\\/]/.test(p);
  const lastSeg = p.split(/[\\/]/).pop() ?? '';
  const hasExt = EXT_RE.test(lastSeg);
  if (!hasSep && !hasExt && !KNOWN_EXTENSIONLESS.test(p)) return false;
  // Bare root-ish tokens like "/" or "./" or "a/b" with single-char noise
  if (hasSep && !hasExt) {
    const segs = p.split(/[\\/]/).filter((s) => s && s !== '.' && s !== '..' && s !== '~');
    if (segs.length < 2 && !KNOWN_EXTENSIONLESS.test(p)) return false;
  }
  // Skip common dotted identifiers (console.log, e.g., i.e.) without separators
  if (!hasSep && /^(?:e\.g|i\.e|etc|vs)$/i.test(p.replace(/\.$/, ''))) return false;
  return true;
}

export function extractPathCandidates(text: string): PathCandidate[] {
  if (!text || !/[\\/.]/.test(text)) return [];
  const out: PathCandidate[] = [];
  PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PATH_RE.exec(text)) !== null) {
    const raw = m[0];
    const p = m[1];
    if (!raw) {
      PATH_RE.lastIndex++;
      continue;
    }
    // Skip URL schemes / hosts (e.g. "https" in https://, "example.com" in emails)
    const after = text.slice(m.index + raw.length, m.index + raw.length + 3);
    if (after.startsWith('://')) continue;
    if (text[m.index + raw.length] === '@') continue;
    if (!isPlausiblePath(p)) continue;
    const line = toInt(m[2]) ?? toInt(m[5]) ?? toInt(m[7]);
    const column = toInt(m[3]) ?? toInt(m[8]);
    const endLine = toInt(m[4]) ?? toInt(m[6]);
    out.push({
      raw,
      path: p,
      line,
      column,
      endLine: endLine && line && endLine >= line ? endLine : undefined,
      start: m.index,
      end: m.index + raw.length,
    });
  }
  return out;
}
