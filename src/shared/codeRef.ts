/**
 * REQ-08: semantic code-reference helpers shared by the extension host and webview.
 */

export interface SimpleSymbol {
  name: string;
  kind: string;
  startLine: number; // 1-based inclusive
  endLine: number; // 1-based inclusive
  children?: SimpleSymbol[];
}

/** Symbol kinds that make meaningful semantic labels (functions, classes, components, ...). */
const MEANINGFUL_KINDS = new Set([
  'Function',
  'Method',
  'Constructor',
  'Class',
  'Interface',
  'Enum',
  'Struct',
  'Module',
  'Namespace',
  'Property',
  'Field',
  'Variable',
  'Constant',
  'Object',
]);

/**
 * Returns the deepest meaningful symbol fully enclosing [startLine, endLine].
 * Variables/properties are only used when no function/class encloses the range.
 */
export function findEnclosingSymbol(
  symbols: SimpleSymbol[],
  startLine: number,
  endLine: number,
): SimpleSymbol | undefined {
  let best: SimpleSymbol | undefined;
  const PRIMARY = new Set(['Function', 'Method', 'Constructor', 'Class', 'Interface', 'Enum', 'Struct', 'Module', 'Namespace']);
  const visit = (list: SimpleSymbol[], depth: number) => {
    for (const s of list) {
      if (s.startLine <= startLine && s.endLine >= endLine) {
        if (MEANINGFUL_KINDS.has(s.kind)) {
          const better =
            !best ||
            (PRIMARY.has(s.kind) && !PRIMARY.has(best.kind)) ||
            (PRIMARY.has(s.kind) === PRIMARY.has(best.kind) && s.endLine - s.startLine <= best.endLine - best.startLine);
          if (better) best = s;
        }
        if (s.children?.length) visit(s.children, depth + 1);
      }
    }
  };
  visit(symbols, 0);
  return best;
}

export function firstNonEmptyLine(code: string, max = 60): string {
  const line = code.split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function basenameOf(p: string): string {
  return p.replace(/\\/g, '/').split('/').pop() || p;
}

/** `auth.ts · validateToken (L42-68)` or `auth.ts · const x = … (L3-9, 7 lines)` */
export function formatCodeRefLabel(ref: {
  relativePath: string;
  startLine: number;
  endLine: number;
  symbolName?: string;
  code?: string;
}): string {
  const file = basenameOf(ref.relativePath);
  const range = ref.startLine === ref.endLine ? `L${ref.startLine}` : `L${ref.startLine}-${ref.endLine}`;
  if (ref.symbolName) return `${file} · ${ref.symbolName} (${range})`;
  const preview = ref.code ? firstNonEmptyLine(ref.code, 40) : '';
  const count = ref.endLine - ref.startLine + 1;
  return preview ? `${file} · ${preview} (${range}, ${count} lines)` : `${file} (${range})`;
}

/** Whitespace-insensitive comparison used to detect drift of a referenced snippet. */
export function snippetsEquivalent(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trimEnd())
      .join('\n')
      .trim();
  return norm(a) === norm(b);
}
