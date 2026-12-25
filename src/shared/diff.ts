/**
 * Line-level diff engine shared by the extension host (Hunk-level apply/revert) and the
 * webview (inline unified/split Diff rendering) for REQ-06.
 *
 * Lines are split on `\n` only (a trailing `\r` stays attached to its line) so that
 * reconstructing a file from diff ops is byte-exact for both LF and CRLF files.
 */

export type DiffOpKind = 'ctx' | 'add' | 'del';

export interface DiffOp {
  kind: DiffOpKind;
  text: string;
  /** 1-based line number in the old (before) file; present for ctx/del */
  oldLine?: number;
  /** 1-based line number in the new (after) file; present for ctx/add */
  newLine?: number;
}

export interface DiffHunk {
  /** Stable index of this hunk within the change (0-based) */
  id: number;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  added: number;
  removed: number;
  /** Inclusive op index range covered by this hunk (including context) */
  opStart: number;
  opEnd: number;
  lines: DiffOp[];
}

export type HunkReviewState = 'pending' | 'accepted' | 'rejected';

export const DEFAULT_DIFF_CONTEXT = 3;

/** Bound on edit distance before falling back to a coarse replace of the changed region. */
const MAX_EDIT_DISTANCE = 2000;

export function splitDiffLines(text: string): string[] {
  return text === '' ? [] : text.split('\n');
}

/**
 * Myers O((N+M)·D) line diff with common prefix/suffix trimming.
 */
export function diffLines(before: string[], after: string[]): DiffOp[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start++;
  }
  let endA = before.length;
  let endB = after.length;
  while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) {
    endA--;
    endB--;
  }

  const midOps = myers(before.slice(start, endA), after.slice(start, endB));

  const ops: DiffOp[] = [];
  let oldNo = 1;
  let newNo = 1;
  const pushCtx = (text: string) => {
    ops.push({ kind: 'ctx', text, oldLine: oldNo++, newLine: newNo++ });
  };
  for (let i = 0; i < start; i++) pushCtx(before[i]);
  for (const op of midOps) {
    if (op.kind === 'ctx') pushCtx(op.text);
    else if (op.kind === 'del') ops.push({ kind: 'del', text: op.text, oldLine: oldNo++ });
    else ops.push({ kind: 'add', text: op.text, newLine: newNo++ });
  }
  for (let i = endA; i < before.length; i++) pushCtx(before[i]);
  return ops;
}

function myers(a: string[], b: string[]): Array<{ kind: DiffOpKind; text: string }> {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text) => ({ kind: 'add' as const, text }));
  if (m === 0) return a.map((text) => ({ kind: 'del' as const, text }));

  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 4);
  // trace[d] holds the compact slice of V (k in [-d-1, d+1]) *before* step d → O(D²) memory
  const trace: Int32Array[] = [];
  let dFound = -1;
  const limit = Math.min(max, MAX_EDIT_DISTANCE);

  outer: for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        dFound = d;
        break outer;
      }
    }
  }

  if (dFound < 0) {
    // Pathological diff: coarse replace keeps reconstruction correct and bounded
    return [
      ...a.map((text) => ({ kind: 'del' as const, text })),
      ...b.map((text) => ({ kind: 'add' as const, text })),
    ];
  }

  // Backtrack through the trace
  const result: Array<{ kind: DiffOpKind; text: string }> = [];
  let x = n;
  let y = m;
  for (let d = dFound; d >= 0; d--) {
    const tv = trace[d];
    const base = d + 1; // tv[base + k] === V[k] before step d
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && tv[base + k - 1] < tv[base + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = d === 0 ? 0 : tv[base + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      result.push({ kind: 'ctx', text: a[x - 1] });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) {
        result.push({ kind: 'add', text: b[y - 1] });
      } else {
        result.push({ kind: 'del', text: a[x - 1] });
      }
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    result.push({ kind: 'ctx', text: a[x - 1] });
    x--;
    y--;
  }
  return result.reverse();
}

/**
 * Groups diff ops into unified-diff hunks with `context` lines of surrounding context.
 */
export function buildHunks(ops: DiffOp[], context = DEFAULT_DIFF_CONTEXT): DiffHunk[] {
  const changeIdx: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== 'ctx') changeIdx.push(i);
  }
  if (changeIdx.length === 0) return [];

  const oldBefore = new Int32Array(ops.length + 1);
  const newBefore = new Int32Array(ops.length + 1);
  for (let i = 0; i < ops.length; i++) {
    oldBefore[i + 1] = oldBefore[i] + (ops[i].kind !== 'add' ? 1 : 0);
    newBefore[i + 1] = newBefore[i] + (ops[i].kind !== 'del' ? 1 : 0);
  }

  const ranges: Array<[number, number]> = [];
  let curStart = changeIdx[0];
  let curEnd = changeIdx[0];
  for (let j = 1; j < changeIdx.length; j++) {
    const idx = changeIdx[j];
    if (idx - curEnd - 1 <= context * 2) {
      curEnd = idx;
    } else {
      ranges.push([curStart, curEnd]);
      curStart = idx;
      curEnd = idx;
    }
  }
  ranges.push([curStart, curEnd]);

  return ranges.map(([s, e], id) => {
    const opStart = Math.max(0, s - context);
    const opEnd = Math.min(ops.length - 1, e + context);
    const lines = ops.slice(opStart, opEnd + 1);
    let added = 0;
    let removed = 0;
    let oldLines = 0;
    let newLines = 0;
    for (const op of lines) {
      if (op.kind === 'add') added++;
      if (op.kind === 'del') removed++;
      if (op.kind !== 'add') oldLines++;
      if (op.kind !== 'del') newLines++;
    }
    return {
      id,
      oldStart: oldBefore[opStart] + (oldLines > 0 ? 1 : 0),
      oldLines,
      newStart: newBefore[opStart] + (newLines > 0 ? 1 : 0),
      newLines,
      added,
      removed,
      opStart,
      opEnd,
      lines,
    };
  });
}

/**
 * Rebuilds file content from diff ops where `rejected` hunks are reverted to the old side
 * and every other hunk keeps the new side.
 */
export function reconstructContent(
  ops: DiffOp[],
  hunks: DiffHunk[],
  rejected: ReadonlySet<number>,
): string {
  const opHunk = new Int32Array(ops.length).fill(-1);
  for (const h of hunks) {
    for (let i = h.opStart; i <= h.opEnd; i++) opHunk[i] = h.id;
  }
  const out: string[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.kind === 'ctx') {
      out.push(op.text);
      continue;
    }
    const isRejected = rejected.has(opHunk[i]);
    if (op.kind === 'add' && !isRejected) out.push(op.text);
    if (op.kind === 'del' && isRejected) out.push(op.text);
  }
  return out.join('\n');
}

export function computeHunks(
  before: string,
  after: string,
  context = DEFAULT_DIFF_CONTEXT,
): { ops: DiffOp[]; hunks: DiffHunk[] } {
  const ops = diffLines(splitDiffLines(before), splitDiffLines(after));
  return { ops, hunks: buildHunks(ops, context) };
}
