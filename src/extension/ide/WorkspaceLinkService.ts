import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { PathCheckResult } from '../../shared/types.js';

export interface OpenFileRequest {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
  /** Open beside the active editor (Cmd/Ctrl+Click) instead of the preview tab */
  split?: boolean;
}

export type FindFilesFn = (basename: string) => Promise<string[]>;

const HIGHLIGHT_MS = 1500;

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolves chat-mentioned paths against the workspace (existence + directory check) and
 * opens them with precise line positioning and a short highlight (REQ-07).
 */
export class WorkspaceLinkService implements vscode.Disposable {
  private activeDecoration: vscode.TextEditorDecorationType | null = null;
  private decorationTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly getRoots: () => string[],
    private readonly findFiles: FindFilesFn = defaultFindFiles,
  ) {}

  /** Resolves a single raw path to an absolute workspace path (or null when not inside the workspace). */
  async resolvePath(raw: string): Promise<PathCheckResult> {
    const roots = this.getRoots().map((r) => path.resolve(r));
    const cleaned = raw.trim().replace(/^file:\/\//, '');
    const candidates: string[] = [];

    if (cleaned.startsWith('~/')) {
      candidates.push(path.join(os.homedir(), cleaned.slice(2)));
    } else if (path.isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned)) {
      candidates.push(path.resolve(cleaned));
    } else {
      for (const root of roots) {
        candidates.push(path.resolve(root, cleaned));
      }
    }

    for (const abs of candidates) {
      if (!roots.some((root) => isInside(root, abs))) continue;
      try {
        const st = await fs.stat(abs);
        return {
          exists: true,
          isDirectory: st.isDirectory(),
          resolvedPath: abs,
          relativePath: this.toRelative(abs, roots),
        };
      } catch {
        // try next
      }
    }

    // Bare file names from stack traces (e.g. "App.vue:12"): resolve when unique in the workspace
    if (!/[\\/]/.test(cleaned) && roots.length > 0) {
      try {
        const matches = await this.findFiles(cleaned);
        if (matches.length === 1 && roots.some((root) => isInside(root, matches[0]))) {
          const abs = path.resolve(matches[0]);
          return {
            exists: true,
            isDirectory: false,
            resolvedPath: abs,
            relativePath: this.toRelative(abs, roots),
          };
        }
      } catch {
        // ignore search failures
      }
    }

    return { exists: false, isDirectory: false };
  }

  async checkPaths(paths: string[]): Promise<Record<string, PathCheckResult>> {
    const unique = Array.from(new Set(paths.filter((p) => typeof p === 'string' && p.length > 0))).slice(0, 200);
    const results = await Promise.all(unique.map(async (p) => [p, await this.resolvePath(p)] as const));
    return Object.fromEntries(results);
  }

  async openFile(req: OpenFileRequest): Promise<{ opened: boolean; message?: string }> {
    const res = await this.resolvePath(req.path);
    if (!res.exists || !res.resolvedPath) {
      return { opened: false, message: `Path not found in workspace: ${req.path}` };
    }
    const uri = vscode.Uri.file(res.resolvedPath);

    if (res.isDirectory) {
      await vscode.commands.executeCommand('revealInExplorer', uri);
      return { opened: true };
    }

    const startLine = Math.max(0, (req.line ?? 1) - 1);
    const startCol = Math.max(0, (req.column ?? 1) - 1);
    const endLine = Math.max(startLine, (req.endLine ?? req.line ?? 1) - 1);
    const selection = new vscode.Range(startLine, startCol, startLine, startCol);

    const editor = await vscode.window.showTextDocument(uri, {
      // Preview tabs are reused, so clicking many links never piles up tabs
      preview: !req.split,
      viewColumn: req.split ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
      selection: req.line ? selection : undefined,
      preserveFocus: false,
    });

    if (req.line) {
      const highlightRange = new vscode.Range(startLine, 0, endLine, Number.MAX_SAFE_INTEGER);
      editor.revealRange(highlightRange, vscode.TextEditorRevealType.InCenter);
      this.flashHighlight(editor, highlightRange);
    }
    return { opened: true };
  }

  private flashHighlight(editor: vscode.TextEditor, range: vscode.Range): void {
    this.clearHighlight();
    const decoration = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.findMatchForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Center,
    });
    editor.setDecorations(decoration, [range]);
    this.activeDecoration = decoration;
    this.decorationTimer = setTimeout(() => this.clearHighlight(), HIGHLIGHT_MS);
  }

  private clearHighlight(): void {
    if (this.decorationTimer) {
      clearTimeout(this.decorationTimer);
      this.decorationTimer = null;
    }
    this.activeDecoration?.dispose();
    this.activeDecoration = null;
  }

  private toRelative(abs: string, roots: string[]): string {
    const root = roots.find((r) => isInside(r, abs));
    return root ? path.relative(root, abs).replace(/\\/g, '/') || '.' : abs;
  }

  dispose(): void {
    this.clearHighlight();
  }
}

async function defaultFindFiles(basename: string): Promise<string[]> {
  if (!/^[\w@+\-.]+$/.test(basename)) return [];
  const uris = await vscode.workspace.findFiles(`**/${basename}`, '**/{node_modules,.git,dist,out,build}/**', 2);
  return uris.map((u) => u.fsPath);
}
