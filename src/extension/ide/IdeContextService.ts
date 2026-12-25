import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
  AttachedContext,
  IdeContextState,
  IdeDiagnosticItem,
} from '../../shared/types.js';

const MAX_SELECTION_CHARS = 12000;
const MAX_DIAGNOSTICS = 25;

export class IdeContextService implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly onDidChangeEmitter = new vscode.EventEmitter<IdeContextState>();
  readonly onDidChange = this.onDidChangeEmitter.event;
  private debounceTimer: NodeJS.Timeout | null = null;
  private lastState: IdeContextState;

  constructor() {
    this.lastState = this.captureState();

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.scheduleEmit()),
      vscode.window.onDidChangeTextEditorSelection(() => this.scheduleEmit()),
      vscode.languages.onDidChangeDiagnostics(() => this.scheduleEmit()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleEmit()),
    );
  }

  private scheduleEmit(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.lastState = this.captureState();
      this.onDidChangeEmitter.fire(this.lastState);
    }, 150);
  }

  getWorkspaceRoot(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  getWorkspaceRoots(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  }

  toRelativePath(filePath: string): string {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return filePath;
    }
    const rel = path.relative(root, filePath);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/');
    }
    return filePath;
  }

  captureState(): IdeContextState {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    const editor = vscode.window.activeTextEditor;

    let activeFile: IdeContextState['activeFile'];
    let selection: IdeContextState['selection'];
    const diagnostics: IdeDiagnosticItem[] = [];

    if (editor && editor.document.uri.scheme === 'file') {
      const filePath = editor.document.uri.fsPath;
      const relativePath = this.toRelativePath(filePath);
      activeFile = {
        filePath,
        relativePath,
        languageId: editor.document.languageId,
      };

      if (!editor.selection.isEmpty) {
        const rawText = editor.document.getText(editor.selection);
        selection = {
          filePath,
          relativePath,
          startLine: editor.selection.start.line + 1,
          endLine: editor.selection.end.line + 1,
          text:
            rawText.length > MAX_SELECTION_CHARS
              ? `${rawText.slice(0, MAX_SELECTION_CHARS)}\n... [truncated]`
              : rawText,
        };
      }

      const fileDiags = vscode.languages.getDiagnostics(editor.document.uri);
      for (const d of fileDiags) {
        if (
          d.severity !== vscode.DiagnosticSeverity.Error &&
          d.severity !== vscode.DiagnosticSeverity.Warning
        ) {
          continue;
        }
        diagnostics.push({
          filePath,
          relativePath,
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          severity: d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning',
          message: d.message,
          source: d.source,
          code: typeof d.code === 'object' ? String(d.code.value) : d.code ? String(d.code) : undefined,
        });
        if (diagnostics.length >= MAX_DIAGNOSTICS) {
          break;
        }
      }
    }

    return {
      workspaceName: workspaceFolder?.name,
      workspaceRoot: workspaceFolder?.uri.fsPath,
      activeFile,
      selection,
      diagnostics,
    };
  }

  getState(): IdeContextState {
    this.lastState = this.captureState();
    return this.lastState;
  }

  async searchWorkspaceFiles(query: string): Promise<string[]> {
    const clean = query.trim();
    const pattern = clean ? `**/*${clean}*` : '**/*';
    const uris = await vscode.workspace.findFiles(
      pattern,
      '{**/node_modules/**,**/.git/**,**/dist/**,**/build/**,**/.next/**}',
      30,
    );
    return uris.map((u) => this.toRelativePath(u.fsPath)).sort();
  }

  buildPromptWithContext(
    userPrompt: string,
    attached?: AttachedContext,
  ): { prompt: string; labels: string[] } {
    const state = this.captureState();
    const sections: string[] = [];
    const labels: string[] = [];

    if (attached?.includeActiveFile && state.activeFile) {
      sections.push(
        `Active file: \`${state.activeFile.relativePath}\` (language: ${state.activeFile.languageId})`,
      );
      labels.push(state.activeFile.relativePath);
    }

    if (attached?.includeSelection && state.selection) {
      const sel = state.selection;
      sections.push(
        `Selected code from \`${sel.relativePath}\` (lines ${sel.startLine}-${sel.endLine}):\n\`\`\`\n${sel.text}\n\`\`\``,
      );
      labels.push(`${sel.relativePath}:${sel.startLine}-${sel.endLine}`);
    }

    if (attached?.includeDiagnostics && state.diagnostics.length > 0) {
      const lines = state.diagnostics.map((d) => {
        const codePart = d.code ? ` [${d.source ?? 'diag'}:${d.code}]` : d.source ? ` [${d.source}]` : '';
        return `- [${d.severity.toUpperCase()}] ${d.relativePath}:${d.line}:${d.column}${codePart}: ${d.message}`;
      });
      sections.push(`Current IDE diagnostics:\n${lines.join('\n')}`);
      labels.push(`${state.diagnostics.length} diagnostics`);
    }

    if (attached?.extraFiles && attached.extraFiles.length > 0) {
      const uniqueFiles = Array.from(new Set(attached.extraFiles));
      sections.push(`Referenced workspace files:\n${uniqueFiles.map((f) => `- \`${f}\``).join('\n')}`);
      for (const f of uniqueFiles) {
        labels.push(`@${f}`);
      }
    }

    if (sections.length === 0) {
      return { prompt: userPrompt, labels };
    }

    const prompt = `<ide_context>\n${sections.join('\n\n')}\n</ide_context>\n\n${userPrompt}`;
    return { prompt, labels };
  }

  dispose(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.onDidChangeEmitter.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
