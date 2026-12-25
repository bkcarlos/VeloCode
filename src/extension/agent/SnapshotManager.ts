import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { FileChangeRecord } from '../../shared/types.js';

export const SNAPSHOT_SCHEME = 'velocode-snapshot';

export interface StoredFileSnapshot {
  id: string;
  turnId: string;
  filePath: string;
  relativePath: string;
  existedBefore: boolean;
  beforeContent: string;
  record: FileChangeRecord;
}

/**
 * Fast line-level addition/removal counter for Diff badges.
 */
export function computeLineDiffStats(before: string, after: string): {
  addedLines: number;
  removedLines: number;
} {
  if (before === after) {
    return { addedLines: 0, removedLines: 0 };
  }
  const beforeLines = before === '' ? [] : before.split(/\r?\n/);
  const afterLines = after === '' ? [] : after.split(/\r?\n/);

  // Trim common prefix and suffix for O(n) fast path on typical edits
  let start = 0;
  while (
    start < beforeLines.length &&
    start < afterLines.length &&
    beforeLines[start] === afterLines[start]
  ) {
    start++;
  }
  let endBefore = beforeLines.length - 1;
  let endAfter = afterLines.length - 1;
  while (
    endBefore >= start &&
    endAfter >= start &&
    beforeLines[endBefore] === afterLines[endAfter]
  ) {
    endBefore--;
    endAfter--;
  }

  const midBefore = beforeLines.slice(start, endBefore + 1);
  const midAfter = afterLines.slice(start, endAfter + 1);

  // Use multiset overlap for huge diffs to avoid quadratic memory, LCS for normal diffs
  if (midBefore.length * midAfter.length > 250_000) {
    const counts = new Map<string, number>();
    for (const line of midBefore) {
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    let common = 0;
    for (const line of midAfter) {
      const c = counts.get(line) ?? 0;
      if (c > 0) {
        counts.set(line, c - 1);
        common++;
      }
    }
    return {
      addedLines: Math.max(0, midAfter.length - common),
      removedLines: Math.max(0, midBefore.length - common),
    };
  }

  const m = midBefore.length;
  const n = midAfter.length;
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (midBefore[i - 1] === midAfter[j - 1]) {
        curr[j] = prev[j - 1] + 1;
      } else {
        curr[j] = prev[j] > curr[j - 1] ? prev[j] : curr[j - 1];
      }
    }
    [prev, curr] = [curr, prev];
    curr.fill(0);
  }
  const lcs = prev[n];
  return {
    addedLines: n - lcs,
    removedLines: m - lcs,
  };
}

export class SnapshotManager implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly snapshotsById = new Map<string, StoredFileSnapshot>();
  private readonly turnFileIndex = new Map<string, string>(); // `${turnId}::${resolvedPath}` -> snapshotId
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.onDidChangeEmitter.event;
  private registration: vscode.Disposable | null = null;

  registerProvider(): vscode.Disposable {
    if (!this.registration) {
      this.registration = vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, this);
    }
    return this.registration;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const changeId = uri.authority || uri.path.split('/').filter(Boolean)[0];
    const snap = changeId ? this.snapshotsById.get(changeId) : undefined;
    return snap ? snap.beforeContent : '';
  }

  async captureBeforeEdit(
    turnId: string,
    filePath: string,
    relativePath: string,
  ): Promise<StoredFileSnapshot> {
    const resolved = path.resolve(filePath);
    const key = `${turnId}::${resolved}`;
    const existingId = this.turnFileIndex.get(key);
    if (existingId) {
      const existing = this.snapshotsById.get(existingId);
      if (existing) {
        return existing;
      }
    }

    let existedBefore = true;
    let beforeContent = '';
    try {
      beforeContent = await fs.readFile(resolved, 'utf8');
    } catch {
      existedBefore = false;
      beforeContent = '';
    }

    const id = `chg_${crypto.randomUUID().slice(0, 10)}`;
    const snapshot: StoredFileSnapshot = {
      id,
      turnId,
      filePath: resolved,
      relativePath,
      existedBefore,
      beforeContent,
      record: {
        id,
        turnId,
        filePath: resolved,
        relativePath,
        status: existedBefore ? 'modified' : 'created',
        addedLines: 0,
        removedLines: 0,
        reverted: false,
      },
    };

    this.snapshotsById.set(id, snapshot);
    this.turnFileIndex.set(key, id);
    return snapshot;
  }

  async recordAfterEdit(
    turnId: string,
    filePath: string,
    relativePath: string,
    checkpointUuid?: string,
  ): Promise<FileChangeRecord | null> {
    const resolved = path.resolve(filePath);
    const key = `${turnId}::${resolved}`;
    let id = this.turnFileIndex.get(key);
    if (!id) {
      // File was modified without prior capture (e.g. edge case); treat as created
      const created = await this.captureBeforeEdit(turnId, resolved, relativePath);
      created.existedBefore = false;
      created.beforeContent = '';
      id = created.id;
    }

    const snapshot = this.snapshotsById.get(id);
    if (!snapshot) {
      return null;
    }

    let afterContent = '';
    let existsAfter = true;
    try {
      afterContent = await fs.readFile(resolved, 'utf8');
    } catch {
      existsAfter = false;
      afterContent = '';
    }

    const { addedLines, removedLines } = computeLineDiffStats(snapshot.beforeContent, afterContent);
    const status: FileChangeRecord['status'] = !snapshot.existedBefore
      ? 'created'
      : !existsAfter
        ? 'deleted'
        : 'modified';

    snapshot.record = {
      ...snapshot.record,
      checkpointUuid: checkpointUuid ?? snapshot.record.checkpointUuid,
      status,
      addedLines,
      removedLines,
      reverted: false,
    };

    return { ...snapshot.record };
  }

  attachCheckpointToTurn(turnId: string, checkpointUuid: string): void {
    for (const snap of this.snapshotsById.values()) {
      if (snap.turnId === turnId) {
        snap.record.checkpointUuid = checkpointUuid;
      }
    }
  }

  getTurnSnapshots(turnId: string): StoredFileSnapshot[] {
    const results: StoredFileSnapshot[] = [];
    for (const snap of this.snapshotsById.values()) {
      if (snap.turnId === turnId) {
        results.push(snap);
      }
    }
    return results;
  }

  getSnapshot(changeId: string): StoredFileSnapshot | undefined {
    return this.snapshotsById.get(changeId);
  }

  async openDiff(changeId: string): Promise<boolean> {
    const snap = this.snapshotsById.get(changeId);
    if (!snap) {
      return false;
    }

    const encodedFile = snap.relativePath.replace(/\\/g, '/');
    const beforeUri = vscode.Uri.parse(`${SNAPSHOT_SCHEME}://${snap.id}/${encodeURI(encodedFile)}`);
    this.onDidChangeEmitter.fire(beforeUri);

    const afterUri = vscode.Uri.file(snap.filePath);
    const title = `${path.basename(snap.filePath)} (Before ↔ Current · VeloCode)`;

    await vscode.commands.executeCommand('vscode.diff', beforeUri, afterUri, title, {
      preview: true,
      preserveFocus: false,
    });
    return true;
  }

  async revertFile(changeId: string): Promise<{ reverted: boolean; message: string }> {
    const snap = this.snapshotsById.get(changeId);
    if (!snap) {
      return { reverted: false, message: 'Snapshot not found (may be from an older VS Code session).' };
    }

    try {
      if (!snap.existedBefore) {
        await fs.rm(snap.filePath, { force: true });
      } else {
        await fs.mkdir(path.dirname(snap.filePath), { recursive: true });
        await fs.writeFile(snap.filePath, snap.beforeContent, 'utf8');
      }
      snap.record.reverted = true;
      return { reverted: true, message: `Reverted ${snap.relativePath}` };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { reverted: false, message: `Failed to revert ${snap.relativePath}: ${msg}` };
    }
  }

  async revertTurn(turnId: string): Promise<{ revertedCount: number; errors: string[] }> {
    const snaps = this.getTurnSnapshots(turnId);
    let revertedCount = 0;
    const errors: string[] = [];

    for (const snap of snaps) {
      if (snap.record.reverted) {
        continue;
      }
      const res = await this.revertFile(snap.id);
      if (res.reverted) {
        revertedCount++;
      } else {
        errors.push(res.message);
      }
    }

    return { revertedCount, errors };
  }

  dispose(): void {
    this.registration?.dispose();
    this.onDidChangeEmitter.dispose();
    this.snapshotsById.clear();
    this.turnFileIndex.clear();
  }
}
