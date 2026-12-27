import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

// Git subfolders share the repository's memory. A separate clone gets its own
// directory, even if the folder name and remote URL are identical.
async function projectRoot(workspace: string): Promise<string> {
  const root = await fs.realpath(workspace);
  for (let dir = root; ; dir = path.dirname(dir)) {
    const marker = path.join(dir, '.git');
    const entry = await fs.lstat(marker).catch(() => undefined);
    if (entry?.isDirectory()) return dir;
    if (entry?.isFile()) {
      // Linked worktrees point to <repo>/.git/worktrees/<id>. Only share
      // memory if Git's reverse pointer confirms this exact checkout.
      try {
        const pointer = /^gitdir:\s*(.+)$/i.exec((await fs.readFile(marker, 'utf8')).trim());
        if (!pointer) return dir;
        const gitDir = await fs.realpath(path.resolve(dir, pointer[1]));
        const parent = path.dirname(gitDir);
        const common = path.dirname(parent);
        if (path.basename(parent) !== 'worktrees' || path.basename(common) !== '.git') return dir;
        const backlink = (await fs.readFile(path.join(gitDir, 'gitdir'), 'utf8')).trim();
        if (await fs.realpath(path.resolve(gitDir, backlink)) === marker) return path.dirname(common);
      } catch {
        // Unavailable or unrelated metadata must not link two projects.
      }
      return dir;
    }
    if (dir === path.dirname(dir)) return root;
  }
}

export async function projectMemoryPath(userDir: string, workspace: string): Promise<string> {
  const root = await projectRoot(workspace);
  const name = path.basename(root).replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 48) || 'project';
  const key = createHash('sha256').update(root).digest('hex').slice(0, 20);
  return path.join(userDir, 'projects', `${name}-${key}`, 'MEMORY.md');
}
