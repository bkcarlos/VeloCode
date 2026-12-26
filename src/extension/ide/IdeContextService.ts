import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { findEnclosingSymbol, type SimpleSymbol } from '../../shared/codeRef.js';
import type {
  AttachedContext,
  CodeSnippetRef,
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
  private symbolCache: { key: string; name?: string; kind?: string } | null = null;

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
      void (async () => {
        const editor = vscode.window.activeTextEditor;
        if (editor && !editor.selection.isEmpty && editor.document.uri.scheme === 'file') {
          await this.resolveSymbol(editor);
        }
        this.lastState = this.captureState();
        this.onDidChangeEmitter.fire(this.lastState);
      })();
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
        const symKey = `${editor.document.uri.toString()}:${editor.document.version}:${editor.selection.start.line}-${editor.selection.end.line}`;
        const sym = this.symbolCache?.key === symKey ? this.symbolCache : undefined;
        selection = {
          filePath,
          relativePath,
          startLine: editor.selection.start.line + 1,
          endLine: editor.selection.end.line + 1,
          text:
            rawText.length > MAX_SELECTION_CHARS
              ? `${rawText.slice(0, MAX_SELECTION_CHARS)}\n... [truncated]`
              : rawText,
          symbolName: sym?.name,
          symbolKind: sym?.kind,
          languageId: editor.document.languageId,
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
  ): { prompt: string; labels: string[]; snippets: CodeSnippetRef[] } {
    const state = this.captureState();
    const sections: string[] = [];
    const labels: string[] = [];
    const snippets: CodeSnippetRef[] = [];

    if (attached?.includeActiveFile && state.activeFile) {
      sections.push(
        `Active file: \`${state.activeFile.relativePath}\` (language: ${state.activeFile.languageId})`,
      );
      labels.push(state.activeFile.relativePath);
    }

    if (attached?.includeSelection && state.selection) {
      const sel = state.selection;
      const symbolNote = sel.symbolName
        ? `, inside ${(sel.symbolKind ?? 'symbol').toLowerCase()} \`${sel.symbolName}\``
        : '';
      sections.push(
        `Selected code from \`${sel.relativePath}\` (lines ${sel.startLine}-${sel.endLine}${symbolNote}):\n\`\`\`\n${sel.text}\n\`\`\``,
      );
      labels.push(`${sel.relativePath}:${sel.startLine}-${sel.endLine}`);
      snippets.push({
        id: `snip_${crypto.randomUUID().slice(0, 8)}`,
        filePath: sel.filePath,
        relativePath: sel.relativePath,
        startLine: sel.startLine,
        endLine: sel.endLine,
        languageId: sel.languageId,
        symbolName: sel.symbolName,
        symbolKind: sel.symbolKind,
        code: sel.text,
        capturedAt: Date.now(),
      });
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
      return { prompt: userPrompt, labels, snippets };
    }

    const prompt = `<ide_context>\n${sections.join('\n\n')}\n</ide_context>\n\n${userPrompt}`;
    return { prompt, labels, snippets };
  }

  /** REQ-08: reads the current content of a line range (for "original location changed" detection). */
  async readRange(filePath: string, startLine: number, endLine: number): Promise<{ exists: boolean; text?: string }> {
    const roots = this.getWorkspaceRoots();
    const abs = path.isAbsolute(filePath) ? filePath : roots[0] ? path.join(roots[0], filePath) : filePath;
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
      const start = Math.max(0, startLine - 1);
      const end = Math.min(doc.lineCount - 1, endLine - 1);
      if (start > end) return { exists: true, text: '' };
      const range = new vscode.Range(start, 0, end, doc.lineAt(end).text.length);
      return { exists: true, text: doc.getText(range) };
    } catch {
      return { exists: false };
    }
  }

  private async resolveSymbol(editor: vscode.TextEditor): Promise<void> {
    const sel = editor.selection;
    const key = `${editor.document.uri.toString()}:${editor.document.version}:${sel.start.line}-${sel.end.line}`;
    if (this.symbolCache?.key === key) return;
    try {
      const raw = await vscode.commands.executeCommand<Array<vscode.DocumentSymbol | vscode.SymbolInformation>>(
        'vscode.executeDocumentSymbolProvider',
        editor.document.uri,
      );
      const toSimple = (s: vscode.DocumentSymbol | vscode.SymbolInformation): SimpleSymbol => {
        const range = 'range' in s ? s.range : s.location.range;
        return {
          name: s.name,
          kind: vscode.SymbolKind[s.kind] ?? 'Unknown',
          startLine: range.start.line + 1,
          endLine: range.end.line + 1,
          children: 'children' in s && s.children ? s.children.map(toSimple) : undefined,
        };
      };
      const found = findEnclosingSymbol((raw ?? []).map(toSimple), sel.start.line + 1, sel.end.line + 1);
      this.symbolCache = { key, name: found?.name, kind: found?.kind };
    } catch {
      this.symbolCache = { key };
    }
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
