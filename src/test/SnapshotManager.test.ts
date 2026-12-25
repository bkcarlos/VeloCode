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
    commands: {
      executeCommand: vi.fn(),
    },
  };
});

import { computeLineDiffStats, SnapshotManager } from '../extension/agent/SnapshotManager.js';

describe('computeLineDiffStats', () => {
  it('computes added and removed lines accurately', () => {
    expect(computeLineDiffStats('a\nb\nc', 'a\nb\nc')).toEqual({ addedLines: 0, removedLines: 0 });
    expect(computeLineDiffStats('', 'line1\nline2')).toEqual({ addedLines: 2, removedLines: 0 });
    expect(computeLineDiffStats('a\nb\nc', 'a\nx\ny\nc')).toEqual({ addedLines: 2, removedLines: 1 });
  });
});

describe('SnapshotManager', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('captures pre-edit snapshots, tracks diff stats, and reverts modified & created files', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-snap-'));
    tempDirs.push(tmpDir);

    const existingFile = path.join(tmpDir, 'hello.ts');
    const newFile = path.join(tmpDir, 'created.ts');
    await fs.writeFile(existingFile, 'const a = 1;\nconst b = 2;\n', 'utf8');

    const mgr = new SnapshotManager();

    // Capture before edits
    await mgr.captureBeforeEdit('turn-1', existingFile, 'hello.ts');
    await mgr.captureBeforeEdit('turn-1', newFile, 'created.ts');

    // Simulate agent mutating existing file twice in the same turn + creating a new file
    await fs.writeFile(existingFile, 'const a = 10;\nconst b = 2;\nconst c = 3;\n', 'utf8');
    await fs.writeFile(newFile, 'export const ok = true;\n', 'utf8');

    const modChange = await mgr.recordAfterEdit('turn-1', existingFile, 'hello.ts');
    const createChange = await mgr.recordAfterEdit('turn-1', newFile, 'created.ts');

    expect(modChange?.status).toBe('modified');
    expect(modChange?.addedLines).toBe(2);
    expect(modChange?.removedLines).toBe(1);

    expect(createChange?.status).toBe('created');
    expect(createChange?.addedLines).toBe(2); // includes trailing newline line

    // Revert entire turn
    const revertRes = await mgr.revertTurn('turn-1');
    expect(revertRes.revertedCount).toBe(2);
    expect(revertRes.errors).toEqual([]);

    const restoredExisting = await fs.readFile(existingFile, 'utf8');
    expect(restoredExisting).toBe('const a = 1;\nconst b = 2;\n');

    await expect(fs.access(newFile)).rejects.toThrow();
    mgr.dispose();
  });
});
