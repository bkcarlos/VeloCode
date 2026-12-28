import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { projectMemoryPath } from './projectPath.js';
import type { MemoryItem, MemoryPromptSummary, MemoryState } from '../../shared/types.js';

/**
 * REQ-13: Transparent & controllable cross-session memory.
 *
 * Loads editable bullets from local project memory and whole-file rules from the workspace.
 */

export interface KeyValueStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface MemoryManagerOptions {
  getRoots: () => string[];
  /** Local storage for per-project memory on the extension host. */
  userDir: string;
  projectStore: KeyValueStore;
}

const DISABLED_KEY = 'velocode.memory.disabled';
const RULE_FILE_NAMES = new Set(['CLAUDE.md', 'AGENTS.md']);
const MAX_SCAN_DEPTH = 4;
const MAX_SCAN_DIRS = 2500;
const MAX_FILE_CHARS = 8_000;
const MAX_TOTAL_CHARS = 24_000;
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'vendor',
]);

const PROJECT_HEADER = '# Project Memory\n\nDurable project conventions saved by VeloCode. One rule per bullet; edit freely.\n\n';
function shortHash(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 10);
}

interface ParsedBullet {
  content: string;
  startLine: number;
  endLine: number;
}

/** Parses top-level `- ` / `* ` bullets (with indented continuation lines) from markdown. */
export function parseBullets(markdown: string): ParsedBullet[] {
  const lines = markdown.split('\n');
  const out: ParsedBullet[] = [];
  let current: ParsedBullet | null = null;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, '');
    if (/^\s*```/.test(raw)) {
      // A top-level fence ends the current bullet; an indented fence belongs to it
      if (current && !/^\s{2,}```/.test(raw) && !inFence) {
        out.push(current);
        current = null;
      }
      inFence = !inFence;
      if (current) {
        current.content += `\n${raw.trim()}`;
        current.endLine = i;
      }
      continue;
    }
    const m = !inFence ? raw.match(/^[-*]\s+(.*)$/) : null;
    if (m) {
      if (current) out.push(current);
      current = { content: m[1].trim(), startLine: i, endLine: i };
      continue;
    }
    if (current && (/^\s{2,}\S/.test(raw) || (inFence && raw.trim() !== ''))) {
      current.content += `\n${raw.trim()}`;
      current.endLine = i;
      continue;
    }
    if (current && raw.trim() === '') {
      continue;
    }
    if (current) {
      out.push(current);
      current = null;
    }
  }
  if (current) out.push(current);
  return out.filter((b) => b.content.length > 0);
}

function firstHeading(markdown: string): string | undefined {
  const m = markdown.match(/^#{1,3}\s+(.+)$/m);
  return m?.[1]?.trim();
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… [truncated ${text.length - max} chars]` : text;
}

export class MemoryManager {
  private cache?: { root?: string; items: MemoryItem[] };
  private project?: { root: string; file: string };

  constructor(private readonly opts: MemoryManagerOptions) {}

  private get root(): string | undefined {
    return this.opts.getRoots()[0];
  }

  async getProjectMemoryPath(): Promise<string | undefined> {
    const root = this.root;
    if (!root) return;
    if (this.project?.root !== root) {
      this.project = { root, file: await projectMemoryPath(this.opts.userDir, root) };
    }
    return this.project.file;
  }

  async ensureFile(): Promise<string | undefined> {
    const file = await this.getProjectMemoryPath();
    if (!file) return;
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(file, PROJECT_HEADER, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return file;
  }

  get projectsDir(): string {
    return path.join(this.opts.userDir, 'projects');
  }

  private disabledSet(): Set<string> {
    return new Set(this.opts.projectStore.get<string[]>(DISABLED_KEY) ?? []);
  }

  private async saveDisabled(set: Set<string>): Promise<void> {
    await this.opts.projectStore.update(DISABLED_KEY, Array.from(set));
  }

  invalidate(): void {
    this.cache = undefined;
  }

  /** Discovers shared rule files: .velo/rules/*.md, nested CLAUDE.md / AGENTS.md. */
  async discoverProjectFiles(root = this.root): Promise<string[]> {
    if (!root) return [];
    const found: string[] = [];
    for (const dir of [path.join(root, '.velo', 'rules')]) {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const e of entries.filter((x) => x.isFile() && x.name.toLowerCase().endsWith('.md')).sort((a, b) => a.name.localeCompare(b.name))) {
          found.push(path.join(dir, e.name));
        }
      } catch {
        // none
      }
    }
    // Native compatibility: CLAUDE.md / AGENTS.md (root first, then nested sub-directories, breadth-first)
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
    let scanned = 0;
    while (queue.length > 0 && scanned < MAX_SCAN_DIRS) {
      const { dir, depth } = queue.shift()!;
      scanned++;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const files = entries.filter((e) => e.isFile() && RULE_FILE_NAMES.has(e.name)).map((e) => e.name).sort();
      for (const name of files) found.push(path.join(dir, name));
      // `.claude/CLAUDE.md` is also a common location
      if (depth === 0) {
        const nested = path.join(dir, '.claude', 'CLAUDE.md');
        try {
          if ((await fs.stat(nested)).isFile()) found.push(nested);
        } catch {
          // none
        }
      }
      if (depth >= MAX_SCAN_DEPTH) continue;
      for (const e of entries) {
        if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) {
          queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
        }
      }
    }
    return Array.from(new Set(found));
  }

  private async entries(file: string, disabled: Set<string>): Promise<MemoryItem[]> {
    let content: string;
    try {
      content = await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const source = path.basename(file);
    const prefix = `project:${path.basename(path.dirname(file))}/${source}`;
    return parseBullets(content).map((b) => {
      const id = `${prefix}#${shortHash(b.content)}`;
      return {
        id, scope: 'project', kind: 'entry', source,
        title: b.content.split('\n')[0].slice(0, 120),
        content: b.content, enabled: !disabled.has(id), editable: true, line: b.startLine + 1,
      };
    });
  }

  async list(force = false): Promise<MemoryItem[]> {
    const root = this.root;
    if (this.cache && this.cache.root === root && !force) return this.cache.items.map((i) => ({ ...i }));
    const items: MemoryItem[] = [];
    const projectDisabled = this.disabledSet();
    const filePath = await this.getProjectMemoryPath();
    if (root && filePath) {
      items.push(...await this.entries(filePath, projectDisabled));
      for (const file of await this.discoverProjectFiles(root)) {
        let content: string;
        try {
          content = await fs.readFile(file, 'utf8');
        } catch {
          continue;
        }
        const rel = path.relative(root, file).replace(/\\/g, '/');
        const relDir = path.posix.dirname(rel);
        const scopeDir = relDir === '.' || relDir === '.claude' ? undefined : relDir;
        if (!content.trim()) continue;
        const id = `project:${rel}`;
        items.push({
          id,
          scope: 'project',
          kind: 'rule-file',
          source: rel,
          title: firstHeading(content) ?? rel,
          content: content.trim(),
          enabled: !projectDisabled.has(id),
          editable: false,
          appliesTo: scopeDir,
        });
      }
    }

    if (this.root !== root) throw new Error('Workspace changed while loading project memory.');
    this.cache = { root, items };
    return items.map((i) => ({ ...i }));
  }

  async getState(sessionExcluded: string[] = []): Promise<MemoryState> {
    return {
      items: await this.list(),
      sessionExcluded,
      projectFile: await this.getProjectMemoryPath(),
    };
  }

  private async appendBullet(file: string, content: string): Promise<void> {
    const existing = await fs.readFile(file, 'utf8');
    const normalized = content
      .trim()
      .split('\n')
      .map((l, idx) => (idx === 0 ? l.trim() : `  ${l.trim()}`))
      .join('\n');
    const sep = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
    await fs.appendFile(file, `${sep}- ${normalized}\n`, 'utf8');
  }

  async add(content: string): Promise<MemoryItem> {
    const text = content.trim();
    if (!text) throw new Error('Memory content is empty.');
    const file = await this.ensureFile();
    if (!file) throw new Error('No workspace folder is open; project memory is unavailable.');
    const items = await this.list(true);
    const duplicate = items.find((i) => i.kind === 'entry' && i.content === text);
    if (duplicate) return duplicate;
    await this.appendBullet(file, text);
    const refreshed = await this.list(true);
    const created = refreshed.find((i) => i.kind === 'entry' && i.content === text.split('\n').map((l) => l.trim()).join('\n'));
    if (!created) throw new Error('Failed to save memory entry.');
    return created;
  }

  private async fileFor(item: MemoryItem): Promise<string | undefined> {
    if (item.kind === 'entry') return this.getProjectMemoryPath();
    return this.root ? path.join(this.root, item.source) : undefined;
  }

  async resolveSourcePath(id: string): Promise<{ path: string; line?: number } | undefined> {
    const item = (await this.list()).find((i) => i.id === id);
    if (!item) return undefined;
    const file = await this.fileFor(item);
    return file ? { path: file, line: item.line } : undefined;
  }

  private async rewriteBullet(item: MemoryItem, replacement: string | null): Promise<void> {
    const file = await this.fileFor(item);
    if (!file) throw new Error('Memory source file is unavailable.');
    const content = await fs.readFile(file, 'utf8');
    const bullets = parseBullets(content);
    const target = bullets.find((b) => shortHash(b.content) === item.id.split('#').pop());
    if (!target) throw new Error('Memory entry no longer exists in its source file.');
    const lines = content.split('\n');
    const newLines =
      replacement === null
        ? []
        : replacement
            .trim()
            .split('\n')
            .map((l, idx) => (idx === 0 ? `- ${l.trim()}` : `  ${l.trim()}`));
    lines.splice(target.startLine, target.endLine - target.startLine + 1, ...newLines);
    await fs.writeFile(file, lines.join('\n'), 'utf8');
  }

  async update(id: string, patch: { content?: string; enabled?: boolean }): Promise<MemoryItem | undefined> {
    const item = (await this.list(true)).find((i) => i.id === id);
    if (!item) throw new Error('Memory item not found.');
    let currentId = id;
    if (patch.content !== undefined && patch.content.trim() !== item.content) {
      if (!item.editable) throw new Error('Rule files are edited in the editor (open source file).');
      if (!patch.content.trim()) throw new Error('Memory content is empty.');
      await this.rewriteBullet(item, patch.content);
      const disabled = this.disabledSet();
      const wasDisabled = disabled.delete(id);
      const normalized = patch.content.trim().split('\n').map((l) => l.trim()).join('\n');
      currentId = `${id.slice(0, id.lastIndexOf('#'))}#${shortHash(normalized)}`;
      if (wasDisabled) disabled.add(currentId);
      await this.saveDisabled(disabled);
    }
    if (patch.enabled !== undefined) {
      const disabled = this.disabledSet();
      if (patch.enabled) disabled.delete(currentId);
      else disabled.add(currentId);
      await this.saveDisabled(disabled);
    }
    const refreshed = await this.list(true);
    return refreshed.find((i) => i.id === currentId);
  }

  async remove(id: string): Promise<void> {
    const item = (await this.list(true)).find((i) => i.id === id);
    if (!item) return;
    if (!item.editable) throw new Error('Rule files cannot be deleted from VeloCode; disable them instead.');
    await this.rewriteBullet(item, null);
    const disabled = this.disabledSet();
    if (disabled.delete(id)) await this.saveDisabled(disabled);
    this.invalidate();
  }

  /**
   * Builds the system-prompt memory block from enabled, non-excluded items with per-source labels.
   */
  async buildPromptBlock(sessionExcluded: string[] = []): Promise<{ block: string; summary: MemoryPromptSummary }> {
    const excluded = new Set(sessionExcluded);
    const active = (await this.list()).filter((i) => i.enabled && !excluded.has(i.id));
    const summary: MemoryPromptSummary = {
      projectCount: active.length,
      loadedIds: active.map((i) => i.id),
    };
    if (active.length === 0) return { block: '', summary };

    const parts: string[] = [
      '# Persistent Memory (auto-loaded)',
      'The following project rules and preferences were loaded from memory. Follow them unless the user explicitly overrides them in this conversation. Rules scoped to a sub-directory apply only when working on files under it.',
    ];
    let budget = MAX_TOTAL_CHARS;
    const take = (text: string) => {
      const t = text.length > budget ? truncate(text, Math.max(0, budget)) : text;
      budget -= t.length;
      return t;
    };

    parts.push('', '## Project rules');
    const bySource = new Map<string, MemoryItem[]>();
    for (const i of active) {
      const arr = bySource.get(i.source) ?? [];
      arr.push(i);
      bySource.set(i.source, arr);
    }
    for (const [source, group] of bySource) {
      if (budget <= 0) break;
      const scopeNote = group[0].appliesTo ? ` (applies when working under ${group[0].appliesTo}/)` : '';
      parts.push(`### From ${source}${scopeNote}`);
      if (group[0].kind === 'rule-file') {
        parts.push(take(truncate(group[0].content, MAX_FILE_CHARS)));
      } else {
        parts.push(take(group.map((g) => `- ${g.content}`).join('\n')));
      }
    }
    return { block: parts.join('\n'), summary };
  }
}
