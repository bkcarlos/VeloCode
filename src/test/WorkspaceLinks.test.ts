import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const executeCommand = vi.fn();
const showTextDocument = vi.fn();
const setDecorations = vi.fn();
const revealRange = vi.fn();
const decorationDispose = vi.fn();

vi.mock('vscode', () => {
  class Range {
    constructor(
      public startLine: number,
      public startCol: number,
      public endLine: number,
      public endCol: number,
    ) {}
  }
  class ThemeColor {
    constructor(public id: string) {}
  }
  return {
    Range,
    ThemeColor,
    Uri: { file: (p: string) => ({ fsPath: p }) },
    ViewColumn: { Active: -1, Beside: -2 },
    TextEditorRevealType: { InCenter: 2 },
    OverviewRulerLane: { Center: 2 },
    commands: { executeCommand: (...args: unknown[]) => executeCommand(...args) },
    window: {
      showTextDocument: async (...args: unknown[]) => {
        showTextDocument(...args);
        return { setDecorations, revealRange };
      },
      createTextEditorDecorationType: () => ({ dispose: decorationDispose }),
    },
    workspace: { findFiles: async () => [] },
  };
});

import { extractPathCandidates } from '../shared/pathLinks.js';
import { WorkspaceLinkService } from '../extension/ide/WorkspaceLinkService.js';

describe('extractPathCandidates', () => {
  const pick = (text: string) =>
    extractPathCandidates(text).map((c) => ({
      path: c.path,
      line: c.line,
      column: c.column,
      endLine: c.endLine,
    }));

  it('recognizes common path + location formats', () => {
    expect(pick('see src/a.ts:42 for details')).toEqual([{ path: 'src/a.ts', line: 42, column: undefined, endLine: undefined }]);
    expect(pick('a.ts:42:15')).toEqual([{ path: 'a.ts', line: 42, column: 15, endLine: undefined }]);
    expect(pick('a.ts#L42-L60')).toEqual([{ path: 'a.ts', line: 42, column: undefined, endLine: 60 }]);
    expect(pick('src/x.ts:10-20')).toEqual([{ path: 'src/x.ts', line: 10, column: undefined, endLine: 20 }]);
    expect(pick('error in src/main.ts(12,5): TS2322')).toEqual([{ path: 'src/main.ts', line: 12, column: 5, endLine: undefined }]);
    expect(pick('./scripts/build.mjs and ../lib/util.js')).toEqual([
      { path: './scripts/build.mjs', line: undefined, column: undefined, endLine: undefined },
      { path: '../lib/util.js', line: undefined, column: undefined, endLine: undefined },
    ]);
    expect(pick('/Users/me/proj/src/index.ts:3')).toEqual([{ path: '/Users/me/proj/src/index.ts', line: 3, column: undefined, endLine: undefined }]);
    expect(pick('the src/components/ dir')).toEqual([{ path: 'src/components', line: undefined, column: undefined, endLine: undefined }]);
  });

  it('keeps Unicode and quoted spaces in paths, preserving location and offsets', () => {
    const text = '见：源码/入口.ts:22 和 `项目 目录/文件 名.ts#L3-L8`';
    const hits = extractPathCandidates(text);
    expect(hits.map(h => h.path)).toEqual(['源码/入口.ts', '项目 目录/文件 名.ts']);
    expect(hits[1]).toMatchObject({ line: 3, endLine: 8 });
    for (const h of hits) expect(text.slice(h.start, h.end)).toBe(h.raw);
  });

  it('extracts paths from stack traces', () => {
    const trace = 'TypeError: x is undefined\n    at run (src/extension/agent/AgentRunner.ts:812:17)\n    at Object.<anonymous> (node_modules/pkg/index.js:5:3)';
    const res = pick(trace).map((c) => `${c.path}:${c.line}:${c.column}`);
    expect(res).toContain('src/extension/agent/AgentRunner.ts:812:17');
    expect(res).toContain('node_modules/pkg/index.js:5:3');
  });

  it('ignores URLs, versions, emails and sentence punctuation', () => {
    expect(pick('visit https://example.com/docs/a.html now')).toEqual([]);
    expect(pick('upgrade to v0.3.0 or 1.2.3')).toEqual([]);
    expect(pick('mail me@example.com')).toEqual([]);
    expect(pick('Edit README.md.')).toEqual([{ path: 'README.md', line: undefined, column: undefined, endLine: undefined }]);
    expect(pick('e.g. something')).toEqual([]);
  });
});

describe('REQ-07 WorkspaceLinkService', () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  async function makeWorkspace() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req07-'));
    tempDirs.push(root);
    await fs.mkdir(path.join(root, 'src', 'deep'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'line1\nline2\n', 'utf8');
    await fs.writeFile(path.join(root, 'src', 'deep', 'Unique.vue'), '<template/>', 'utf8');
    return root;
  }

  it('validates existence only inside workspace roots and detects directories', async () => {
    const root = await makeWorkspace();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-outside-'));
    tempDirs.push(outside);
    await fs.writeFile(path.join(outside, 'secret.txt'), 'x', 'utf8');

    const svc = new WorkspaceLinkService(() => [root], async (name) =>
      name === 'Unique.vue' ? [path.join(root, 'src', 'deep', 'Unique.vue')] : [],
    );
    const res = await svc.checkPaths([
      'src/a.ts',
      './src/a.ts',
      'src',
      'src/missing.ts',
      path.join(outside, 'secret.txt'),
      'Unique.vue',
    ]);
    expect(res['src/a.ts']).toMatchObject({ exists: true, isDirectory: false, relativePath: 'src/a.ts' });
    expect(res['./src/a.ts'].exists).toBe(true);
    expect(res.src).toMatchObject({ exists: true, isDirectory: true });
    expect(res['src/missing.ts'].exists).toBe(false);
    expect(res[path.join(outside, 'secret.txt')].exists).toBe(false);
    expect(res['Unique.vue']).toMatchObject({ exists: true, relativePath: 'src/deep/Unique.vue' });
  });

  it('opens files in preview mode at the target line with a temporary highlight, and reveals directories', async () => {
    vi.useFakeTimers();
    const root = await makeWorkspace();
    const svc = new WorkspaceLinkService(() => [root], async () => []);

    const res = await svc.openFile({ path: 'src/a.ts', line: 2, column: 3 });
    expect(res.opened).toBe(true);
    const [uri, opts] = showTextDocument.mock.calls[0] as [{ fsPath: string }, { preview: boolean; viewColumn: number }];
    expect(uri.fsPath).toBe(path.join(root, 'src', 'a.ts'));
    expect(opts.preview).toBe(true);
    expect(opts.viewColumn).toBe(-1);
    expect(revealRange).toHaveBeenCalledTimes(1);
    expect(setDecorations).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1600);
    expect(decorationDispose).toHaveBeenCalled();

    await svc.openFile({ path: 'src/a.ts', line: 1, split: true });
    const [, splitOpts] = showTextDocument.mock.calls[1] as [unknown, { preview: boolean; viewColumn: number }];
    expect(splitOpts.preview).toBe(false);
    expect(splitOpts.viewColumn).toBe(-2);

    await svc.openFile({ path: 'src/deep' });
    expect(executeCommand).toHaveBeenCalledWith('revealInExplorer', { fsPath: path.join(root, 'src', 'deep') });

    const missing = await svc.openFile({ path: 'nope/x.ts' });
    expect(missing.opened).toBe(false);
    svc.dispose();
    vi.useRealTimers();
  });
});
