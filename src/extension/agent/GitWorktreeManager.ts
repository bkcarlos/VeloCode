import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface WorktreeHandle {
  id: string;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  isGitWorktree: boolean;
}

export interface WorktreeDiffSummary {
  changedFiles: string[];
  diffStat: string;
}

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
}

/**
 * Manages temporary isolated Git worktrees for concurrent write-capable sub-agents (REQ-05).
 * Ensures parallel sub-agents never race on the user's working tree and cleans up temp worktrees & branches.
 */
export class GitWorktreeManager {
  private readonly active = new Map<string, WorktreeHandle>();

  async isGitRepo(dir: string): Promise<boolean> {
    try {
      const { stdout } = await runGit(dir, ['rev-parse', '--is-inside-work-tree']);
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  async resolveRepoRoot(dir: string): Promise<string | null> {
    try {
      const { stdout } = await runGit(dir, ['rev-parse', '--show-toplevel']);
      const root = stdout.trim();
      return root || null;
    } catch {
      return null;
    }
  }

  async createWorktree(workspaceRoot: string, label = 'sub'): Promise<WorktreeHandle> {
    const id = `wt_${crypto.randomUUID().slice(0, 8)}`;
    const repoRoot = await this.resolveRepoRoot(workspaceRoot);
    const safeLabel = label.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 20) || 'sub';
    const baseTmp = path.join(os.tmpdir(), 'velocode-worktrees');
    await fs.mkdir(baseTmp, { recursive: true });
    const worktreePath = path.join(baseTmp, `${safeLabel}-${id}`);

    if (!repoRoot) {
      // Non-git fallback: isolated temp directory
      await fs.mkdir(worktreePath, { recursive: true });
      const handle: WorktreeHandle = {
        id,
        repoRoot: workspaceRoot,
        worktreePath,
        branchName: '',
        isGitWorktree: false,
      };
      this.active.set(id, handle);
      return handle;
    }

    const branchName = `velocode/subagent-${safeLabel}-${id}`;
    await runGit(repoRoot, ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD']);

    const handle: WorktreeHandle = {
      id,
      repoRoot,
      worktreePath,
      branchName,
      isGitWorktree: true,
    };
    this.active.set(id, handle);
    return handle;
  }

  async inspectChanges(handle: WorktreeHandle): Promise<WorktreeDiffSummary> {
    if (!handle.isGitWorktree) {
      return { changedFiles: [], diffStat: '' };
    }
    try {
      const { stdout: statusOut } = await runGit(handle.worktreePath, ['status', '--porcelain']);
      const changedFiles = statusOut
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.length >= 4)
        .map((line) => line.slice(3).trim().replace(/^"(.*)"$/, '$1'));

      const { stdout: statOut } = await runGit(handle.worktreePath, ['diff', '--stat', 'HEAD']).catch(
        () => ({ stdout: '' }),
      );
      return {
        changedFiles: Array.from(new Set(changedFiles)),
        diffStat: statOut.trim(),
      };
    } catch {
      return { changedFiles: [], diffStat: '' };
    }
  }

  /**
   * Merges modified/created/deleted files from the isolated worktree into the main workspace,
   * then cleans up the temporary worktree & branch.
   */
  async mergeIntoWorkspace(
    handle: WorktreeHandle,
  ): Promise<{ merged: boolean; files: string[]; message: string }> {
    if (!handle.isGitWorktree) {
      await this.removeWorktree(handle);
      return { merged: false, files: [], message: 'Not a Git worktree; nothing to merge.' };
    }

    const { stdout: statusOut } = await runGit(handle.worktreePath, ['status', '--porcelain']);
    const entries = statusOut
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length >= 4);

    if (entries.length === 0) {
      await this.removeWorktree(handle);
      return { merged: true, files: [], message: 'No file changes in worktree to merge.' };
    }

    const appliedFiles: string[] = [];
    for (const line of entries) {
      const code = line.slice(0, 2);
      const rawRel = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
      // Handle rename "old -> new"
      const rel = rawRel.includes(' -> ') ? rawRel.split(' -> ').pop()!.trim() : rawRel;
      const srcPath = path.join(handle.worktreePath, rel);
      const dstPath = path.join(handle.repoRoot, rel);

      if (code.includes('D')) {
        await fs.rm(dstPath, { force: true });
        appliedFiles.push(rel);
      } else {
        await fs.mkdir(path.dirname(dstPath), { recursive: true });
        await fs.copyFile(srcPath, dstPath);
        appliedFiles.push(rel);
      }
    }

    await this.removeWorktree(handle);
    return {
      merged: true,
      files: appliedFiles,
      message: `Merged ${appliedFiles.length} file(s) from worktree into workspace.`,
    };
  }

  async removeWorktree(handle: WorktreeHandle): Promise<void> {
    this.active.delete(handle.id);
    if (handle.isGitWorktree) {
      await runGit(handle.repoRoot, ['worktree', 'remove', '--force', handle.worktreePath]).catch(
        () => {},
      );
      if (handle.branchName) {
        await runGit(handle.repoRoot, ['branch', '-D', handle.branchName]).catch(() => {});
      }
    }
    await fs.rm(handle.worktreePath, { recursive: true, force: true }).catch(() => {});
  }

  get(id: string): WorktreeHandle | undefined {
    return this.active.get(id);
  }

  async dispose(): Promise<void> {
    const handles = Array.from(this.active.values());
    for (const h of handles) {
      await this.removeWorktree(h);
    }
  }
}
