import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  computeHunks,
  reconstructContent,
  type DiffHunk,
  type DiffOp,
  type HunkReviewState,
} from '../../shared/diff.js';
import type {
  DiffReviewAction,
  FileChangeRecord,
  FileDiffDetail,
  FileReviewStatus,
} from '../../shared/types.js';

export const SNAPSHOT_SCHEME = 'velocode-snapshot';

/** Files above this size skip full-content transfer for context expansion in the webview. */
const MAX_INLINE_CONTENT_BYTES = 512 * 1024;

export interface StoredFileSnapshot {
  id: string;
  turnId: string;
  filePath: string;
  relativePath: string;
  existedBefore: boolean;
  beforeContent: string;
  /** Agent-produced content captured right after the latest edit in this turn */
  afterContent: string;
  existsAfter: boolean;
  /** Per-hunk review decisions keyed by hunk id */
  hunkStates: Map<number, HunkReviewState>;
  /** Hash of the content VeloCode expects on disk (null = file expected to be absent) */
  expectedHash: string | null;
  outdated: boolean;
  record: FileChangeRecord;
}

interface DiffCacheEntry {
  afterContent: string;
  ops: DiffOp[];
  hunks: DiffHunk[];
}

function hashContent(content: string | null): string | null {
  return content === null ? null : crypto.createHash('sha1').update(content).digest('hex');
}

async function readDiskContent(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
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

export function deriveReviewStatus(
  hunkIds: number[],
  states: Map<number, HunkReviewState>,
  outdated: boolean,
): FileReviewStatus {
  if (outdated) return 'outdated';
  if (hunkIds.length === 0) return 'applied';
  let accepted = 0;
  let rejected = 0;
  for (const id of hunkIds) {
    const s = states.get(id) ?? 'pending';
    if (s === 'accepted') accepted++;
    else if (s === 'rejected') rejected++;
  }
  if (rejected === hunkIds.length) return 'reverted';
  if (accepted === hunkIds.length) return 'applied';
  if (rejected > 0) return 'partial';
  return 'pending';
}

export interface ReviewResult {
  ok: boolean;
  message: string;
  record?: FileChangeRecord;
}

export class SnapshotManager implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly snapshotsById = new Map<string, StoredFileSnapshot>();
  private readonly turnFileIndex = new Map<string, string>(); // `${turnId}::${resolvedPath}` -> snapshotId
  private readonly diffCache = new Map<string, DiffCacheEntry>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.onDidChangeEmitter.event;
  private readonly recordListeners = new Set<(record: FileChangeRecord) => void>();
  private registration: vscode.Disposable | null = null;
  private watcher: vscode.Disposable | null = null;
  private readonly pendingChecks = new Map<string, ReturnType<typeof setTimeout>>();

  registerProvider(): vscode.Disposable {
    if (!this.registration) {
      this.registration = vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, this);
    }
    return this.registration;
  }

  /** Subscribes to review-state updates (e.g. a file turning `Outdated` after local edits). */
  onDidChangeRecord(listener: (record: FileChangeRecord) => void): vscode.Disposable {
    this.recordListeners.add(listener);
    return { dispose: () => this.recordListeners.delete(listener) } as vscode.Disposable;
  }

  /**
   * Watches tracked files on disk (content hash) so un-reviewed Diff cards flip to `Outdated`
   * as soon as the file is modified outside VeloCode's review flow.
   */
  startWatching(): vscode.Disposable {
    if (this.watcher) return this.watcher;
    const fsWatcher = vscode.workspace.createFileSystemWatcher?.('**/*');
    if (!fsWatcher) {
      this.watcher = { dispose: () => {} } as vscode.Disposable;
      return this.watcher;
    }
    const onUri = (uri: vscode.Uri) => this.scheduleCheckForPath(uri.fsPath);
    const subs = [fsWatcher.onDidChange(onUri), fsWatcher.onDidCreate(onUri), fsWatcher.onDidDelete(onUri)];
    const saveSub = vscode.workspace.onDidSaveTextDocument?.((doc) =>
      this.scheduleCheckForPath(doc.uri.fsPath),
    );
    this.watcher = {
      dispose: () => {
        for (const s of subs) s.dispose();
        saveSub?.dispose();
        fsWatcher.dispose();
      },
    } as vscode.Disposable;
    return this.watcher;
  }

  private scheduleCheckForPath(fsPath: string): void {
    const resolved = path.resolve(fsPath);
    let tracked = false;
    for (const snap of this.snapshotsById.values()) {
      if (snap.filePath === resolved) {
        tracked = true;
        break;
      }
    }
    if (!tracked) return;
    const existing = this.pendingChecks.get(resolved);
    if (existing) clearTimeout(existing);
    this.pendingChecks.set(
      resolved,
      setTimeout(() => {
        this.pendingChecks.delete(resolved);
        void this.checkPath(resolved);
      }, 150),
    );
  }

  private async checkPath(resolved: string): Promise<void> {
    for (const snap of this.snapshotsById.values()) {
      if (snap.filePath === resolved) {
        await this.refreshOutdated(snap);
      }
    }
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

    const disk = await readDiskContent(resolved);
    const existedBefore = disk !== null;
    const beforeContent = disk ?? '';

    const id = `chg_${crypto.randomUUID().slice(0, 10)}`;
    const snapshot: StoredFileSnapshot = {
      id,
      turnId,
      filePath: resolved,
      relativePath,
      existedBefore,
      beforeContent,
      afterContent: beforeContent,
      existsAfter: existedBefore,
      hunkStates: new Map(),
      expectedHash: hashContent(disk),
      outdated: false,
      record: {
        id,
        turnId,
        filePath: resolved,
        relativePath,
        status: existedBefore ? 'modified' : 'created',
        addedLines: 0,
        removedLines: 0,
        reverted: false,
        reviewStatus: 'pending',
        version: 0,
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
    toolUseId?: string,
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

    const disk = await readDiskContent(resolved);
    const existsAfter = disk !== null;
    const afterContent = disk ?? '';

    const { addedLines, removedLines } = computeLineDiffStats(snapshot.beforeContent, afterContent);
    const status: FileChangeRecord['status'] = !snapshot.existedBefore
      ? 'created'
      : !existsAfter
        ? 'deleted'
        : 'modified';

    snapshot.afterContent = afterContent;
    snapshot.existsAfter = existsAfter;
    snapshot.expectedHash = hashContent(disk);
    snapshot.outdated = false;
    snapshot.hunkStates = new Map();

    snapshot.record = {
      ...snapshot.record,
      checkpointUuid: checkpointUuid ?? snapshot.record.checkpointUuid,
      toolUseId,
      status,
      addedLines,
      removedLines,
      reverted: false,
      reviewStatus: 'pending',
      version: (snapshot.record.version ?? 0) + 1,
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

  private getDiff(snap: StoredFileSnapshot): DiffCacheEntry {
    const cached = this.diffCache.get(snap.id);
    if (cached && cached.afterContent === snap.afterContent) {
      return cached;
    }
    const { ops, hunks } = computeHunks(snap.beforeContent, snap.afterContent);
    const entry = { afterContent: snap.afterContent, ops, hunks };
    this.diffCache.set(snap.id, entry);
    return entry;
  }

  private updateRecordStatus(snap: StoredFileSnapshot): FileChangeRecord {
    const { hunks } = this.getDiff(snap);
    const reviewStatus = deriveReviewStatus(
      hunks.map((h) => h.id),
      snap.hunkStates,
      snap.outdated,
    );
    const allRejected = deriveReviewStatus(hunks.map((h) => h.id), snap.hunkStates, false) === 'reverted';
    snap.record = {
      ...snap.record,
      reviewStatus,
      reverted: hunks.length > 0 && allRejected,
      version: (snap.record.version ?? 0) + 1,
    };
    return { ...snap.record };
  }

  private emitRecord(record: FileChangeRecord): void {
    for (const listener of this.recordListeners) {
      try {
        listener({ ...record });
      } catch {
        // ignore listener failures
      }
    }
  }

  /** Re-checks disk against the expected content hash and flips `Outdated` when needed. */
  async refreshOutdated(snap: StoredFileSnapshot): Promise<boolean> {
    const disk = await readDiskContent(snap.filePath);
    const outdated = hashContent(disk) !== snap.expectedHash;
    if (outdated !== snap.outdated) {
      snap.outdated = outdated;
      const record = this.updateRecordStatus(snap);
      this.emitRecord(record);
    }
    return outdated;
  }

  async getDiffDetail(changeId: string): Promise<FileDiffDetail | null> {
    const snap = this.snapshotsById.get(changeId);
    if (!snap) {
      return null;
    }
    await this.refreshOutdated(snap);
    const { hunks } = this.getDiff(snap);
    const includeContent =
      snap.beforeContent.length + snap.afterContent.length <= MAX_INLINE_CONTENT_BYTES;
    return {
      changeId: snap.id,
      turnId: snap.turnId,
      filePath: snap.filePath,
      relativePath: snap.relativePath,
      status: snap.record.status,
      reviewStatus: snap.record.reviewStatus ?? 'pending',
      version: snap.record.version ?? 0,
      hunks: hunks.map((h) => ({
        id: h.id,
        oldStart: h.oldStart,
        oldLines: h.oldLines,
        newStart: h.newStart,
        newLines: h.newLines,
        added: h.added,
        removed: h.removed,
        state: snap.hunkStates.get(h.id) ?? 'pending',
        lines: h.lines,
      })),
      oldContentLines: includeContent ? snap.beforeContent.split('\n') : undefined,
      newContentLines: includeContent ? snap.afterContent.split('\n') : undefined,
    };
  }

  /**
   * Hunk-level / file-level Accept or Reject.
   * - Accept keeps the agent's content (already on disk) and marks the hunks reviewed.
   * - Reject reverts only the selected hunks on disk, preserving all other hunks.
   * Blocks with a clear message when the file was modified locally (`Outdated`) to avoid clobbering.
   */
  async reviewChange(
    changeId: string,
    action: DiffReviewAction,
    hunkIds?: number[],
  ): Promise<ReviewResult> {
    const snap = this.snapshotsById.get(changeId);
    if (!snap) {
      return { ok: false, message: 'Snapshot not found (may be from an older VS Code session).' };
    }

    if (await this.refreshOutdated(snap)) {
      return {
        ok: false,
        message: `${snap.relativePath} was modified outside this review; the Diff is outdated and was not applied.`,
        record: { ...snap.record },
      };
    }

    const { ops, hunks } = this.getDiff(snap);
    const targetIds = hunkIds && hunkIds.length > 0 ? hunkIds : hunks.map((h) => h.id);
    const validIds = new Set(hunks.map((h) => h.id));
    const nextStates = new Map(snap.hunkStates);
    for (const id of targetIds) {
      if (validIds.has(id)) {
        nextStates.set(id, action === 'accept' ? 'accepted' : 'rejected');
      }
    }

    const rejectedOf = (states: Map<number, HunkReviewState>) =>
      new Set([...states.entries()].filter(([, s]) => s === 'rejected').map(([id]) => id));
    const rejectedNow = rejectedOf(nextStates);
    const rejectedBefore = rejectedOf(snap.hunkStates);
    const diskNeedsUpdate =
      rejectedNow.size !== rejectedBefore.size || [...rejectedNow].some((id) => !rejectedBefore.has(id));

    try {
      if (diskNeedsUpdate) {
        const allRejected = hunks.length > 0 && rejectedNow.size === hunks.length;
        if (allRejected && !snap.existedBefore) {
          await fs.rm(snap.filePath, { force: true });
          snap.expectedHash = null;
        } else if (rejectedNow.size === 0 && !snap.existsAfter) {
          await fs.rm(snap.filePath, { force: true });
          snap.expectedHash = null;
        } else {
          const content = allRejected
            ? snap.beforeContent
            : reconstructContent(ops, hunks, rejectedNow);
          await fs.mkdir(path.dirname(snap.filePath), { recursive: true });
          await fs.writeFile(snap.filePath, content, 'utf8');
          snap.expectedHash = hashContent(content);
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, message: `Failed to update ${snap.relativePath}: ${msg}`, record: { ...snap.record } };
    }

    snap.hunkStates = nextStates;
    const record = this.updateRecordStatus(snap);
    this.emitRecord(record);
    const verb = action === 'accept' ? 'Accepted' : 'Rejected';
    const scope = hunkIds && hunkIds.length > 0 ? `${hunkIds.length} hunk(s) in` : '';
    return { ok: true, message: `${verb} ${scope} ${snap.relativePath}`.replace(/\s+/g, ' ').trim(), record };
  }

  async reviewTurn(
    turnId: string,
    action: DiffReviewAction,
  ): Promise<{ records: FileChangeRecord[]; errors: string[]; count: number }> {
    const records: FileChangeRecord[] = [];
    const errors: string[] = [];
    let count = 0;
    for (const snap of this.getTurnSnapshots(turnId)) {
      const res = await this.reviewChange(snap.id, action);
      if (res.record) records.push(res.record);
      if (res.ok) count++;
      else errors.push(res.message);
    }
    return { records, errors, count };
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
    if (snap.record.reverted) {
      return { reverted: true, message: `Reverted ${snap.relativePath}` };
    }
    const { hunks } = this.getDiff(snap);
    if (hunks.length === 0) {
      // Nothing to diff (e.g. agent rewrote identical content)
      snap.record = { ...snap.record, reverted: true, reviewStatus: 'reverted' };
      return { reverted: true, message: `Reverted ${snap.relativePath}` };
    }
    const res = await this.reviewChange(changeId, 'reject');
    return {
      reverted: res.ok,
      message: res.ok ? `Reverted ${snap.relativePath}` : res.message,
    };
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
    this.watcher?.dispose();
    for (const t of this.pendingChecks.values()) clearTimeout(t);
    this.pendingChecks.clear();
    this.onDidChangeEmitter.dispose();
    this.snapshotsById.clear();
    this.turnFileIndex.clear();
    this.diffCache.clear();
    this.recordListeners.clear();
  }
}
