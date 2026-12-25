import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => {
  class EventEmitter<T> {
    event = () => ({ dispose: () => {} });
    fire(_data?: T) {}
    dispose() {}
  }
  return {
    EventEmitter,
    Uri: {
      parse: (s: string) => ({ toString: () => s, authority: '', path: s }),
      file: (s: string) => ({ fsPath: s, toString: () => `file://${s}` }),
    },
    workspace: {
      registerTextDocumentContentProvider: () => ({ dispose: () => {} }),
    },
    commands: { executeCommand: vi.fn() },
  };
});

import {
  buildHunks,
  computeHunks,
  diffLines,
  reconstructContent,
  splitDiffLines,
} from '../shared/diff.js';
import type { FileChangeRecord } from '../shared/types.js';
import { deriveReviewStatus, SnapshotManager } from '../extension/agent/SnapshotManager.js';

function lines(n: number, prefix = 'line'): string {
  return Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n') + '\n';
}

describe('shared diff engine', () => {
  it('produces minimal ops with correct old/new line numbers', () => {
    const ops = diffLines(splitDiffLines('a\nb\nc\nd'), splitDiffLines('a\nx\nc\nd\ne'));
    expect(ops.map((o) => `${o.kind}:${o.text}`)).toEqual([
      'ctx:a',
      'del:b',
      'add:x',
      'ctx:c',
      'ctx:d',
      'add:e',
    ]);
    expect(ops[1]).toMatchObject({ oldLine: 2 });
    expect(ops[2]).toMatchObject({ newLine: 2 });
    expect(ops[5]).toMatchObject({ newLine: 5 });
  });

  it('builds separate hunks with 3 lines of context and merges nearby changes', () => {
    const before = lines(40);
    const after = before.replace('line 5\n', 'line FIVE\n').replace('line 30\n', 'line THIRTY\n');
    const { hunks } = computeHunks(before, after);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]).toMatchObject({ oldStart: 2, newStart: 2, added: 1, removed: 1, oldLines: 7, newLines: 7 });
    expect(hunks[1].oldStart).toBe(27);

    const near = before.replace('line 5\n', 'X\n').replace('line 9\n', 'Y\n');
    expect(computeHunks(before, near).hunks).toHaveLength(1);
  });

  it('reconstructs content byte-exactly for any accept/reject combination (incl. CRLF)', () => {
    const before = 'a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni\r\nj\r\nk\r\nl\r\n';
    const after = 'a\r\nB\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni\r\nj\r\nK\r\nl\r\nm\r\n';
    const { ops, hunks } = computeHunks(before, after);
    expect(hunks.length).toBe(2);
    expect(reconstructContent(ops, hunks, new Set())).toBe(after);
    expect(reconstructContent(ops, hunks, new Set(hunks.map((h) => h.id)))).toBe(before);
    expect(reconstructContent(ops, hunks, new Set([0]))).toBe(
      'a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni\r\nj\r\nK\r\nl\r\nm\r\n',
    );
  });

  it('handles empty files, full rewrites and large inputs', () => {
    expect(computeHunks('', '').hunks).toEqual([]);
    const created = computeHunks('', 'x\ny\n');
    expect(created.hunks[0]).toMatchObject({ added: 3, removed: 0, oldLines: 0 });
    expect(reconstructContent(created.ops, created.hunks, new Set([0]))).toBe('');

    const big = lines(5000);
    const bigAfter = big.replace('line 2500\n', 'changed\n');
    const res = computeHunks(big, bigAfter);
    expect(res.hunks).toHaveLength(1);
    expect(buildHunks(res.ops, 0)[0].lines).toHaveLength(2);
  });
});

describe('deriveReviewStatus', () => {
  it('maps hunk states to file review status', () => {
    const m = (entries: Array<[number, 'pending' | 'accepted' | 'rejected']>) => new Map(entries);
    expect(deriveReviewStatus([0, 1], m([]), false)).toBe('pending');
    expect(deriveReviewStatus([0, 1], m([[0, 'accepted'], [1, 'accepted']]), false)).toBe('applied');
    expect(deriveReviewStatus([0, 1], m([[0, 'accepted'], [1, 'rejected']]), false)).toBe('partial');
    expect(deriveReviewStatus([0, 1], m([[0, 'rejected'], [1, 'rejected']]), false)).toBe('reverted');
    expect(deriveReviewStatus([0, 1], m([]), true)).toBe('outdated');
  });
});

describe('REQ-06 SnapshotManager hunk-level review', () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function setup() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req06-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'app.ts');
    const before = lines(40);
    await fs.writeFile(file, before, 'utf8');
    const mgr = new SnapshotManager();
    const events: FileChangeRecord[] = [];
    mgr.onDidChangeRecord((r) => events.push(r));
    await mgr.captureBeforeEdit('turn-1', file, 'app.ts');
    const after = before.replace('line 5\n', 'line FIVE\n').replace('line 30\n', 'line THIRTY\n');
    await fs.writeFile(file, after, 'utf8');
    const record = (await mgr.recordAfterEdit('turn-1', file, 'app.ts'))!;
    return { mgr, file, before, after, record, events };
  }

  it('exposes hunks with line numbers and full content for context expansion', async () => {
    const { mgr, record } = await setup();
    const detail = await mgr.getDiffDetail(record.id);
    expect(detail?.reviewStatus).toBe('pending');
    expect(detail?.hunks).toHaveLength(2);
    expect(detail?.hunks[0].lines.some((l) => l.kind === 'add' && l.text === 'line FIVE')).toBe(true);
    expect(detail?.newContentLines?.length).toBe(41);
    mgr.dispose();
  });

  it('rejects a single hunk on disk while keeping the other, then re-applies it', async () => {
    const { mgr, file, before, after, record, events } = await setup();

    const res = await mgr.reviewChange(record.id, 'reject', [1]);
    expect(res.ok).toBe(true);
    expect(res.record?.reviewStatus).toBe('partial');
    expect(await fs.readFile(file, 'utf8')).toBe(before.replace('line 5\n', 'line FIVE\n'));

    const acc = await mgr.reviewChange(record.id, 'accept', [0]);
    expect(acc.record?.reviewStatus).toBe('partial');

    const reapply = await mgr.reviewChange(record.id, 'accept', [1]);
    expect(reapply.record?.reviewStatus).toBe('applied');
    expect(await fs.readFile(file, 'utf8')).toBe(after);
    expect(events.length).toBeGreaterThanOrEqual(3);

    const rejectAll = await mgr.reviewChange(record.id, 'reject');
    expect(rejectAll.record?.reviewStatus).toBe('reverted');
    expect(rejectAll.record?.reverted).toBe(true);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    mgr.dispose();
  });

  it('AC: flips to Outdated after a local edit and blocks blind overwrite', async () => {
    const { mgr, file, record } = await setup();
    const localEdit = (await fs.readFile(file, 'utf8')) + '// my local change\n';
    await fs.writeFile(file, localEdit, 'utf8');

    const detail = await mgr.getDiffDetail(record.id);
    expect(detail?.reviewStatus).toBe('outdated');

    const res = await mgr.reviewChange(record.id, 'reject', [0]);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/outdated/i);
    expect(await fs.readFile(file, 'utf8')).toBe(localEdit);

    const revert = await mgr.revertFile(record.id);
    expect(revert.reverted).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe(localEdit);
    mgr.dispose();
  });

  it('reviewTurn accepts or rejects every file in a turn (created files are removed on reject)', async () => {
    const { mgr, file, before, record } = await setup();
    const created = path.join(path.dirname(file), 'new.ts');
    await mgr.captureBeforeEdit('turn-1', created, 'new.ts');
    await fs.writeFile(created, 'export {};\n', 'utf8');
    await mgr.recordAfterEdit('turn-1', created, 'new.ts');

    const res = await mgr.reviewTurn('turn-1', 'reject');
    expect(res.count).toBe(2);
    expect(res.errors).toEqual([]);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    await expect(fs.access(created)).rejects.toThrow();
    expect(mgr.getSnapshot(record.id)?.record.reviewStatus).toBe('reverted');
    mgr.dispose();
  });
});
