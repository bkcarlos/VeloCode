import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentTool, AgentToolResult } from '@mariozechner/pi-agent-core';
import type { TSchema } from '@mariozechner/pi-ai';
import type { CommandSandboxConfig, SubAgentInfo, SubAgentMode, TaskPlanState, TodoItem, TodoItemStatus } from '../../shared/types.js';
import { formatBytes, imageDimensions, imageMimeFromPath, isSvgPath, MAX_IMAGE_BYTES } from '../../shared/images.js';
import { isLikelyDaemonCommand, killProcessTree, type BackgroundProcessManager } from './BackgroundProcessManager.js';
import { wrapCommandWithSandbox } from './CommandSandbox.js';
import { extractPdfText, isPdfPath } from '../utils/pdfReader.js';
import { fetchWebPage, searchWeb, type WebHttpFetcher } from '../utils/webTools.js';

export type TypeBoxFactory = typeof import('@mariozechner/pi-ai').Type;

export interface CodingToolsHooks {
  onPlanUpdate?: (plan: TaskPlanState) => void;
  /** REQ-13: persist a memory entry (project rule or personal preference) */
  onRemember?: (
    toolCallId: string,
    content: string,
    scope: 'project' | 'user',
  ) => Promise<{ id: string; source: string }>;
  /** REQ-13: search summaries/snippets of past conversations in this workspace */
  onRecall?: (query: string, limit: number) => Promise<string>;
  /** REQ-04: background process manager (enables run_in_background + log/kill tools) */
  background?: BackgroundProcessManager;
  /**
   * REQ-04: notified when a foreground Bash command starts (with a callback that moves it to the
   * background) and again with `null` when it finishes.
   */
  onForegroundCommand?: (toolCallId: string, moveToBackground: (() => string | undefined) | null) => void;
  /** REQ-10: whether the active model accepts image input (images are returned natively when true) */
  visionSupported?: boolean;
  /** REQ-16: optional experimental OS-level command sandbox settings */
  getSandboxConfig?: () => CommandSandboxConfig | undefined;
  /** REQ-17: enable built-in WebSearch & WebFetch tools (default true) */
  enableWebTools?: boolean;
  /** REQ-17: optional HTTP fetcher override for tests */
  webFetcher?: WebHttpFetcher;
  /** REQ-05: dispatch an isolated sub-agent (read-only or Git worktree isolated) */
  onDispatchSubAgent?: (
    task: { title: string; goal: string; mode: SubAgentMode; maxSteps?: number },
    signal?: AbortSignal,
  ) => Promise<SubAgentInfo>;
}

const MAX_READ_CHARS = 30_000;
const MAX_BASH_OUTPUT_CHARS = 30_000;
const MAX_GREP_FILE_BYTES = 1024 * 1024; // 1 MB
const IGNORED_DIRS = new Set([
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
]);

function resolveWorkspacePath(filePath: string, cwd: string): string {
  return path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(cwd, filePath);
}

function isLikelyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').trim();
  let regexStr = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        regexStr += '(?:.*/)?';
        i += 3;
      } else {
        regexStr += '.*';
        i += 2;
      }
    } else if (ch === '*') {
      regexStr += '[^/]*';
      i += 1;
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else if (ch === '{') {
      const closeIdx = normalized.indexOf('}', i + 1);
      if (closeIdx > i + 1) {
        const alternatives = normalized
          .slice(i + 1, closeIdx)
          .split(',')
          .map((alt) => alt.replace(/[.+^$()|[\]\\]/g, '\\$&'));
        regexStr += `(?:${alternatives.join('|')})`;
        i = closeIdx + 1;
      } else {
        regexStr += '\\{';
        i += 1;
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

async function walkFiles(
  rootDir: string,
  baseDir: string,
  limit: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const results: string[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0 && results.length < limit) {
    if (signal?.aborted) {
      throw new Error('Operation aborted');
    }
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (results.length >= limit) {
        break;
      }
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        stack.push(path.join(current, entry.name));
      } else if (entry.isFile()) {
        const full = path.join(current, entry.name);
        results.push(path.relative(baseDir, full).replace(/\\/g, '/'));
      }
    }
  }

  return results;
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const head = text.slice(0, Math.floor(maxChars * 0.7));
  const tail = text.slice(-Math.floor(maxChars * 0.25));
  return {
    text: `${head}\n\n... [truncated ${text.length - head.length - tail.length} chars] ...\n\n${tail}`,
    truncated: true,
  };
}

function textResult<T = Record<string, unknown>>(
  text: string,
  details: T,
): AgentToolResult<T> {
  return {
    content: [{ type: 'text', text }],
    details,
  };
}

/**
 * Creates VeloCode's in-process coding toolset for Pi Agent SDK.
 * Tool names (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`, `TodoWrite`, `UpdatePlan`)
 * and argument keys (`file_path`, `command`, `path`, `pattern`) align directly with
 * PolicyEngine, SnapshotManager, ToolCallCard, and TaskChecklist.
 */
export function createCodingTools(
  cwd: string,
  Type: TypeBoxFactory,
  hooks?: CodingToolsHooks,
): AgentTool<TSchema>[] {
  // Serialize mutating tools (`Write`, `Edit`, `MultiEdit`, `Bash`) while read-only tools run in parallel
  let writeChain: Promise<unknown> = Promise.resolve();
  const withWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(fn, fn);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const readTool: AgentTool<TSchema> = {
    name: 'Read',
    label: 'Read File',
    description:
      'Read a text file from disk with line numbers (optional 1-based offset/limit, default 200 lines). Supports PDF files (pass pages="1-5" to extract specific pages), raster images (PNG/JPG/WebP/GIF), and SVG.',
    parameters: Type.Object({
      file_path: Type.String({ description: 'Absolute or workspace-relative path to the file.' }),
      offset: Type.Optional(
        Type.Number({ description: '1-based starting line number (default: 1).', minimum: 1 }),
      ),
      limit: Type.Optional(
        Type.Number({ description: 'Maximum number of lines to return (default: 200).', minimum: 1 }),
      ),
      pages: Type.Optional(
        Type.String({
          description: 'For PDF files: 1-based page range to extract (e.g. "1-5", "2,4-6"). Defaults to "1-10".',
        }),
      ),
    }),
    async execute(_toolCallId, rawParams, signal, onUpdate) {
      const params = rawParams as { file_path: string; offset?: number; limit?: number; pages?: string };
      const fullPath = resolveWorkspacePath(params.file_path, cwd);
      const rel = path.relative(cwd, fullPath) || fullPath;

      // REQ-17: PDF files are parsed by page range instead of failing the binary check
      if (isPdfPath(fullPath)) {
        const pdfBuf = await fs.readFile(fullPath);
        const pageSpec =
          params.pages ??
          (params.offset !== undefined
            ? `${Math.max(1, Math.floor(params.offset))}-${Math.max(1, Math.floor(params.offset)) + Math.max(1, Math.floor(params.limit ?? 5)) - 1}`
            : undefined);
        const extracted = extractPdfText(pdfBuf, pageSpec);
        const sections: string[] = [];
        if (extracted.outline.length > 0) {
          sections.push(`Outline:\n${extracted.outline.map((t) => `- ${t}`).join('\n')}`);
        }
        for (const page of extracted.pages) {
          sections.push(
            `--- Page ${page.pageNumber} / ${extracted.totalPages} ---\n${page.text || '(no extractable text on this page)'}`,
          );
        }
        const combined = sections.join('\n\n');
        const { text, truncated } = truncateText(combined, MAX_READ_CHARS);
        const header = `PDF ${rel} (${extracted.totalPages} page(s), showing ${extracted.selectedPages.join(', ')})`;
        return textResult(`${header}\n\n${text}`, {
          filePath: fullPath,
          pdf: true,
          totalPages: extracted.totalPages,
          selectedPages: extracted.selectedPages,
          truncated,
        });
      }

      // REQ-10: raster images are returned as native ImageContent for vision-capable models
      const imageMime = imageMimeFromPath(fullPath);
      if (imageMime) {
        const imgBuf = await fs.readFile(fullPath);
        const dims = imageDimensions(imgBuf);
        const dimText = dims ? `${dims.width}×${dims.height}` : 'unknown size';
        const meta = { filePath: fullPath, digest: createHash('sha256').update(imgBuf).digest('hex'), mimeType: imageMime, width: dims?.width, height: dims?.height, bytes: imgBuf.length };
        if (hooks?.visionSupported === false) {
          return textResult(
            `Image ${rel} (${dimText}, ${formatBytes(imgBuf.length)}) was NOT sent: the current model does not support image input. Ask the user to switch to a vision-capable model if the image content is needed.`,
            { image: { ...meta, visionStatus: 'unsupported' } },
          );
        }
        if (imgBuf.length > MAX_IMAGE_BYTES) {
          return textResult(
            `Image ${rel} (${dimText}, ${formatBytes(imgBuf.length)}) exceeds the ${formatBytes(MAX_IMAGE_BYTES)} limit and was not sent.`,
            { image: { ...meta, visionStatus: 'too-large' } },
          );
        }
        return {
          content: [
            { type: 'text', text: `Image ${rel} (${dimText}, ${formatBytes(imgBuf.length)}):` },
            { type: 'image', data: imgBuf.toString('base64'), mimeType: imageMime },
          ],
          details: { image: { ...meta, visionStatus: 'sent' } },
        };
      }

      const buf = await fs.readFile(fullPath);
      if (isLikelyBinary(buf)) {
        throw new Error(`File appears to be binary (${buf.byteLength} bytes): ${params.file_path}`);
      }

      const content = buf.toString('utf8');
      const lines = content.split(/\r?\n/);
      const totalLines = lines.length;
      const startLine = Math.max(1, Math.floor(params.offset ?? 1));
      const maxLines = Math.max(1, Math.min(2000, Math.floor(params.limit ?? 200)));
      const slice = lines.slice(startLine - 1, startLine - 1 + maxLines);

      const width = String(startLine + slice.length).length;
      const numbered: string[] = [];
      for (let idx = 0; idx < slice.length; idx++) {
        if (onUpdate && idx > 0 && idx % 128 === 0) {
          onUpdate(textResult('', { filePath: fullPath, startLine, endLine: startLine + idx - 1, totalLines }));
          await new Promise<void>(resolve => setImmediate(resolve));
          signal?.throwIfAborted();
        }
        numbered.push(`${String(startLine + idx).padStart(width, ' ')} | ${slice[idx]}`);
      }
      const formatted = numbered.join('\n');

      const { text, truncated } = truncateText(formatted, MAX_READ_CHARS);
      const shownEnd = startLine - 1 + slice.length;
      const footer =
        shownEnd < totalLines
          ? `\n\n[Showing lines ${startLine}-${shownEnd} of ${totalLines}. Pass offset=${shownEnd + 1} to read more.]`
          : `\n\n[Total ${totalLines} lines]`;

      return textResult(`${text}${footer}`, {
        filePath: fullPath,
        startLine,
        endLine: shownEnd,
        totalLines,
        truncated,
        // REQ-09: exact line-numbered content the model sees (for hover previews)
        content: text,
        // REQ-10: SVGs are read as text but still previewable as images in the UI
        image: isSvgPath(fullPath)
          ? { filePath: fullPath, mimeType: 'image/svg+xml', digest: createHash('sha256').update(buf).digest('hex'), bytes: buf.length, visionStatus: 'svg-text' }
          : undefined,
      });
    },
  };

  const writeTool: AgentTool<TSchema> = {
    name: 'Write',
    label: 'Write File',
    description:
      'Create a new file or completely overwrite an existing file with UTF-8 content. Creates parent directories automatically.',
    parameters: Type.Object({
      file_path: Type.String({ description: 'Absolute or workspace-relative path to write.' }),
      content: Type.String({ description: 'Full UTF-8 file content to write.' }),
    }),
    async execute(_toolCallId, rawParams) {
      return withWriteLock(async () => {
        const params = rawParams as { file_path: string; content: string };
        const fullPath = resolveWorkspacePath(params.file_path, cwd);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, params.content, 'utf8');
        const lineCount = params.content.split(/\r?\n/).length;
        const byteLength = Buffer.byteLength(params.content, 'utf8');
        return textResult(
          `Wrote ${lineCount} lines (${byteLength} bytes) to ${path.relative(cwd, fullPath) || fullPath}`,
          { filePath: fullPath, lineCount, byteLength },
        );
      });
    },
  };

  const editTool: AgentTool<TSchema> = {
    name: 'Edit',
    label: 'Edit File',
    description:
      'Perform an exact string replacement inside an existing file. Supply enough surrounding context in old_string so it matches uniquely, or set replace_all=true.',
    parameters: Type.Object({
      file_path: Type.String({ description: 'Absolute or workspace-relative path to edit.' }),
      old_string: Type.String({ description: 'Exact text to find in the file.' }),
      new_string: Type.String({ description: 'Replacement text.' }),
      replace_all: Type.Optional(
        Type.Boolean({ description: 'Replace every occurrence instead of requiring a unique match.' }),
      ),
    }),
    async execute(_toolCallId, rawParams) {
      return withWriteLock(async () => {
        const params = rawParams as {
          file_path: string;
          old_string: string;
          new_string: string;
          replace_all?: boolean;
        };
        if (!params.old_string) {
          throw new Error('old_string must not be empty.');
        }
        const fullPath = resolveWorkspacePath(params.file_path, cwd);
        const original = await fs.readFile(fullPath, 'utf8');

        let occurrences = 0;
        let searchPos = 0;
        while (true) {
          const idx = original.indexOf(params.old_string, searchPos);
          if (idx === -1) break;
          occurrences += 1;
          searchPos = idx + params.old_string.length;
        }

        if (occurrences === 0) {
          throw new Error(
            `old_string was not found in ${params.file_path}. Read the file first to verify exact whitespace and content.`,
          );
        }
        if (occurrences > 1 && !params.replace_all) {
          throw new Error(
            `old_string matched ${occurrences} times in ${params.file_path}. Provide more surrounding context or pass replace_all=true.`,
          );
        }

        const updated = params.replace_all
          ? original.split(params.old_string).join(params.new_string)
          : original.replace(params.old_string, () => params.new_string);

        await fs.writeFile(fullPath, updated, 'utf8');
        return textResult(
          `Applied ${params.replace_all ? occurrences : 1} edit(s) to ${path.relative(cwd, fullPath) || fullPath}`,
          { filePath: fullPath, replacements: params.replace_all ? occurrences : 1 },
        );
      });
    },
  };

  const editSpecSchema = Type.Object({
    old_string: Type.String({ description: 'Exact text to find.' }),
    new_string: Type.String({ description: 'Replacement text.' }),
    replace_all: Type.Optional(
      Type.Boolean({ description: 'Replace every occurrence instead of requiring a unique match.' }),
    ),
  });

  const multiEditTool: AgentTool<TSchema> = {
    name: 'MultiEdit',
    label: 'Multi-Edit Files',
    description:
      'Atomically apply multiple exact replacements to one file (`file_path` + `edits`) or across multiple files (`files`). Every edit is validated before writing; if any edit fails, zero files are modified (full rollback).',
    parameters: Type.Object({
      file_path: Type.Optional(
        Type.String({ description: 'Single target file path (used with `edits`).' }),
      ),
      edits: Type.Optional(
        Type.Array(editSpecSchema, {
          description: 'Ordered list of edits to apply atomically to `file_path`.',
        }),
      ),
      files: Type.Optional(
        Type.Array(
          Type.Object({
            file_path: Type.String({ description: 'Target file path.' }),
            edits: Type.Array(editSpecSchema, { description: 'Ordered edits for this file.' }),
          }),
          { description: 'Multi-file atomic edit batches.' },
        ),
      ),
    }),
    async execute(_toolCallId, rawParams) {
      return withWriteLock(async () => {
        const params = rawParams as {
          file_path?: string;
          edits?: Array<{ old_string: string; new_string: string; replace_all?: boolean }>;
          files?: Array<{
            file_path: string;
            edits: Array<{ old_string: string; new_string: string; replace_all?: boolean }>;
          }>;
        };

        const batches: Array<{
          file_path: string;
          edits: Array<{ old_string: string; new_string: string; replace_all?: boolean }>;
        }> = [];
        if (params.files && params.files.length > 0) {
          batches.push(...params.files);
        } else if (params.file_path && params.edits && params.edits.length > 0) {
          batches.push({ file_path: params.file_path, edits: params.edits });
        }
        if (batches.length === 0) {
          throw new Error('MultiEdit requires either (file_path + edits) or non-empty files[].');
        }

        // Phase 1: read & apply every edit in memory so any failure leaves disk untouched
        const planned = new Map<
          string,
          { displayPath: string; original: string; updated: string; replacements: number }
        >();

        for (const batch of batches) {
          if (!batch.edits || batch.edits.length === 0) {
            throw new Error(`No edits provided for ${batch.file_path}.`);
          }
          const fullPath = resolveWorkspacePath(batch.file_path, cwd);
          let entry = planned.get(fullPath);
          if (!entry) {
            const original = await fs.readFile(fullPath, 'utf8');
            entry = {
              displayPath: path.relative(cwd, fullPath) || fullPath,
              original,
              updated: original,
              replacements: 0,
            };
            planned.set(fullPath, entry);
          }

          for (let i = 0; i < batch.edits.length; i++) {
            const ed = batch.edits[i];
            if (!ed.old_string) {
              throw new Error(`Edit #${i + 1} in ${batch.file_path}: old_string must not be empty.`);
            }
            let occurrences = 0;
            let searchPos = 0;
            while (true) {
              const idx = entry.updated.indexOf(ed.old_string, searchPos);
              if (idx === -1) break;
              occurrences += 1;
              searchPos = idx + ed.old_string.length;
            }
            if (occurrences === 0) {
              throw new Error(
                `Edit #${i + 1} in ${batch.file_path} failed: old_string not found. Rolled back all edits (0 files modified).`,
              );
            }
            if (occurrences > 1 && !ed.replace_all) {
              throw new Error(
                `Edit #${i + 1} in ${batch.file_path} matched ${occurrences} times without replace_all=true. Rolled back all edits (0 files modified).`,
              );
            }
            entry.updated = ed.replace_all
              ? entry.updated.split(ed.old_string).join(ed.new_string)
              : entry.updated.replace(ed.old_string, () => ed.new_string);
            entry.replacements += ed.replace_all ? occurrences : 1;
          }
        }

        // Phase 2: write all files; on any I/O error restore previously written files
        const written: Array<{ fullPath: string; original: string }> = [];
        try {
          for (const [fullPath, entry] of planned.entries()) {
            await fs.writeFile(fullPath, entry.updated, 'utf8');
            written.push({ fullPath, original: entry.original });
          }
        } catch (err) {
          for (const w of written.reverse()) {
            await fs.writeFile(w.fullPath, w.original, 'utf8').catch(() => {});
          }
          throw err;
        }

        const summaryLines = Array.from(planned.values()).map(
          (e) => `- ${e.displayPath}: ${e.replacements} edit(s)`,
        );
        const totalEdits = Array.from(planned.values()).reduce((sum, e) => sum + e.replacements, 0);
        return textResult(
          `Atomically applied ${totalEdits} edit(s) across ${planned.size} file(s):\n${summaryLines.join('\n')}`,
          {
            files: Array.from(planned.keys()),
            totalEdits,
          },
        );
      });
    },
  };

  const globTool: AgentTool<TSchema> = {
    name: 'Glob',
    label: 'Find Files',
    description:
      'Find files in the workspace matching a glob pattern (e.g. "**/*.ts", "src/**/*.vue"). Skips node_modules, .git, and dist.',
    parameters: Type.Object({
      pattern: Type.String({ description: 'Glob pattern to match relative file paths.' }),
      path: Type.Optional(
        Type.String({ description: 'Optional subdirectory to search (defaults to workspace root).' }),
      ),
    }),
    async execute(_toolCallId, rawParams, signal) {
      const params = rawParams as { pattern: string; path?: string };
      const searchRoot = params.path ? resolveWorkspacePath(params.path, cwd) : cwd;
      const allFiles = await walkFiles(searchRoot, searchRoot, 10_000, signal);
      const regex = globToRegExp(params.pattern);

      const matched = allFiles
        .filter((rel) => regex.test(rel) || regex.test(path.posix.basename(rel)))
        .sort((a, b) => a.localeCompare(b));

      const capped = matched.slice(0, 200);
      const summary =
        capped.length === 0
          ? `No files matched pattern "${params.pattern}".`
          : capped.join('\n') +
            (matched.length > capped.length
              ? `\n\n[Showing ${capped.length} of ${matched.length} matched files]`
              : '');

      return textResult(summary, { count: matched.length, returned: capped.length });
    },
  };

  const grepTool: AgentTool<TSchema> = {
    name: 'Grep',
    label: 'Search Code',
    description:
      'Search file contents across the workspace using a regular expression or literal string. Returns file:line:text matches.',
    parameters: Type.Object({
      pattern: Type.String({ description: 'Regular expression (or literal text) to search for.' }),
      path: Type.Optional(
        Type.String({ description: 'Optional file or subdirectory to limit search scope.' }),
      ),
      glob: Type.Optional(
        Type.String({ description: 'Optional filename/path glob filter (e.g. "*.ts", "src/**/*.vue").' }),
      ),
      case_insensitive: Type.Optional(
        Type.Boolean({ description: 'Case-insensitive matching (default: false).' }),
      ),
      max_results: Type.Optional(
        Type.Number({ description: 'Maximum matching lines to return (default: 80).', minimum: 1 }),
      ),
    }),
    async execute(_toolCallId, rawParams, signal) {
      const params = rawParams as {
        pattern: string;
        path?: string;
        glob?: string;
        case_insensitive?: boolean;
        max_results?: number;
      };
      const flags = params.case_insensitive ? 'i' : '';
      let regex: RegExp;
      try {
        regex = new RegExp(params.pattern, flags);
      } catch {
        // Fallback to literal search if user/model passed unescaped regex metacharacters
        regex = new RegExp(params.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
      }

      const maxResults = Math.max(1, Math.min(300, Math.floor(params.max_results ?? 80)));
      const targetRoot = params.path ? resolveWorkspacePath(params.path, cwd) : cwd;
      const globRegex = params.glob ? globToRegExp(params.glob) : null;

      let candidateFiles: string[] = [];
      const stat = await fs.stat(targetRoot);
      if (stat.isFile()) {
        candidateFiles = [targetRoot];
      } else {
        const rels = await walkFiles(targetRoot, targetRoot, 8_000, signal);
        candidateFiles = rels
          .filter((rel) => !globRegex || globRegex.test(rel) || globRegex.test(path.posix.basename(rel)))
          .map((rel) => path.join(targetRoot, rel));
      }

      const matches: string[] = [];
      for (const fullPath of candidateFiles) {
        if (signal?.aborted) {
          throw new Error('Operation aborted');
        }
        if (matches.length >= maxResults) {
          break;
        }
        let fstat;
        try {
          fstat = await fs.stat(fullPath);
        } catch {
          continue;
        }
        if (fstat.size > MAX_GREP_FILE_BYTES) {
          continue;
        }
        let buf: Buffer;
        try {
          buf = await fs.readFile(fullPath);
        } catch {
          continue;
        }
        if (isLikelyBinary(buf)) {
          continue;
        }
        const relPath = path.relative(cwd, fullPath).replace(/\\/g, '/');
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            const lineSnippet = lines[i].length > 240 ? `${lines[i].slice(0, 240)}...` : lines[i];
            matches.push(`${relPath}:${i + 1}: ${lineSnippet}`);
            if (matches.length >= maxResults) {
              break;
            }
          }
        }
      }

      const output =
        matches.length === 0
          ? `No matches found for /${params.pattern}/${flags}.`
          : matches.join('\n') +
            (matches.length >= maxResults ? `\n\n[Reached max_results=${maxResults}]` : '');

      return textResult(output, { count: matches.length });
    },
  };

  const bashTool: AgentTool<TSchema> = {
    name: 'Bash',
    label: 'Run Command',
    description:
      'Execute a shell command in the workspace directory. Streams stdout/stderr and returns the combined output.',
    parameters: Type.Object({
      command: Type.String({ description: 'Shell command to run.' }),
      cwd: Type.Optional(
        Type.String({ description: 'Optional working directory (defaults to workspace root).' }),
      ),
      timeout_ms: Type.Optional(
        Type.Number({
          description: 'Command timeout in milliseconds (default: 60000, max: 300000).',
          minimum: 1000,
          maximum: 300_000,
        }),
      ),
      run_in_background: Type.Optional(
        Type.Boolean({
          description:
            'Run as a managed background process and return immediately (use for dev servers, watchers, long builds/tests). Inspect with ReadBackgroundLogs, stop with KillBackgroundProcess. Common long-running commands (npm run dev, vite, next dev, docker compose up, ...) are backgrounded automatically.',
        }),
      ),
    }),
    async execute(toolCallId, rawParams, signal, onUpdate) {
      const params = rawParams as { command: string; cwd?: string; timeout_ms?: number; run_in_background?: boolean };
      const workdir = params.cwd ? resolveWorkspacePath(params.cwd, cwd) : cwd;
      const timeoutMs = Math.max(1000, Math.min(300_000, Math.floor(params.timeout_ms ?? 60_000)));
      const bg = hooks?.background;

      const runInBackground = bg ? (params.run_in_background ?? isLikelyDaemonCommand(params.command)) : false;
      if (bg && runInBackground) {
        const started = bg.start(params.command, workdir, 'agent', toolCallId);
        const info = (await bg.waitForStartup(started.id, 3000)) ?? started;
        const logs = bg.readLogs(started.id, { lines: 40 }).text;
        const status =
          info.status === 'running'
            ? `running (pid ${info.pid ?? '?'})`
            : `${info.status}${info.exitCode !== undefined && info.exitCode !== null ? ` with code ${info.exitCode}` : ''}`;
        const text = [
          `Started background process ${started.id}: ${params.command}`,
          `Status: ${status}${info.ports.length > 0 ? ` · listening ports: ${info.ports.join(', ')}` : ''}`,
          'Use ReadBackgroundLogs to check readiness/output and KillBackgroundProcess to stop it.',
          logs ? `\nInitial output:\n${truncateText(logs, 4000).text}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        if (info.status === 'failed') {
          throw new Error(text);
        }
        return textResult(text, { backgroundId: started.id, ports: info.ports, background: true });
      }

      const isWin = process.platform === 'win32';
      const baseShell = isWin
        ? process.env.COMSPEC || 'cmd.exe'
        : process.platform === 'darwin'
          ? '/bin/zsh'
          : '/bin/bash';
      const baseShellArgs = isWin ? ['/d', '/s', '/c', params.command] : ['-lc', params.command];
      const wrapped = wrapCommandWithSandbox(
        baseShell,
        baseShellArgs,
        cwd,
        hooks?.getSandboxConfig?.(),
      );

      return new Promise<AgentToolResult<Record<string, unknown>>>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('Command aborted before start.'));
          return;
        }

        const child = spawn(wrapped.command, wrapped.args, {
          cwd: workdir,
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          // Own process group on POSIX so timeouts/aborts kill the whole tree (no orphans)
          detached: !isWin,
        });

        let output = '';
        let lastUpdateAt = 0;
        let timedOut = false;
        let aborted = false;
        let settled = false;

        const appendChunk = (chunk: Buffer | string) => {
          output += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          const now = Date.now();
          if (onUpdate && now - lastUpdateAt >= 200) {
            lastUpdateAt = now;
            const preview = truncateText(output, 4000).text;
            onUpdate(textResult(preview, { running: true }));
          }
        };

        child.stdout?.on('data', appendChunk);
        child.stderr?.on('data', appendChunk);

        const killChild = () => {
          killProcessTree(child, 'SIGTERM');
          setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              killProcessTree(child, 'SIGKILL');
            }
          }, 2000).unref();
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, timeoutMs);

        const onAbort = () => {
          aborted = true;
          killChild();
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        // REQ-04: let the user move this long-running command into the background mid-flight
        if (bg && hooks?.onForegroundCommand) {
          hooks.onForegroundCommand(toolCallId, () => {
            if (settled) return undefined;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            child.stdout?.off('data', appendChunk);
            child.stderr?.off('data', appendChunk);
            const info = bg.adopt(child, params.command, workdir, output.trimEnd(), toolCallId);
            hooks.onForegroundCommand?.(toolCallId, null);
            resolve(
              textResult(
                `Moved to background by the user as ${info.id} (still running). Use ReadBackgroundLogs to inspect output and KillBackgroundProcess to stop it.\n\nOutput so far:\n${truncateText(output.trimEnd(), 4000).text || '(none)'}`,
                { backgroundId: info.id, background: true },
              ),
            );
            return info.id;
          });
        }

        child.once('error', (err) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          hooks?.onForegroundCommand?.(toolCallId, null);
          if (settled) return;
          settled = true;
          reject(err);
        });

        child.once('close', (code) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          hooks?.onForegroundCommand?.(toolCallId, null);
          if (settled) return;
          settled = true;

          const { text, truncated } = truncateText(output.trimEnd(), MAX_BASH_OUTPUT_CHARS);
          if (aborted) {
            reject(new Error(`Command aborted by user.\n${text}`));
            return;
          }
          if (timedOut) {
            reject(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s.\n${text}`));
            return;
          }
          if (code !== 0) {
            reject(
              new Error(`Command exited with code ${code ?? 'unknown'}.\n${text || '(no output)'}`),
            );
            return;
          }
          resolve(
            textResult(text || '(command succeeded with no output)', {
              exitCode: 0,
              truncated,
            }),
          );
        });
      });
    },
  };

  const normalizeTodoStatus = (raw: unknown): TodoItemStatus => {
    if (raw === 'completed' || raw === 'in_progress' || raw === 'pending') {
      return raw;
    }
    return 'pending';
  };

  const publishPlan = (title: string | undefined, items: TodoItem[]) => {
    const plan: TaskPlanState = {
      title: title?.trim() || undefined,
      items,
      updatedAt: Date.now(),
    };
    hooks?.onPlanUpdate?.(plan);
    const doneCount = items.filter((i) => i.status === 'completed').length;
    const inProgress = items.find((i) => i.status === 'in_progress');
    const summary = inProgress
      ? `Updated checklist (${doneCount}/${items.length} completed · in progress: ${inProgress.content})`
      : `Updated checklist (${doneCount}/${items.length} completed)`;
    return textResult(summary, { plan });
  };

  const todoWriteTool: AgentTool<TSchema> = {
    name: 'TodoWrite',
    label: 'Update Checklist',
    description:
      'Create or update the live task checklist shown to the user for multi-step work. Pass the full ordered list of items with statuses (pending | in_progress | completed).',
    parameters: Type.Object({
      title: Type.Optional(
        Type.String({ description: 'Optional short checklist heading (e.g. "Refactor Auth Flow").' }),
      ),
      todos: Type.Array(
        Type.Object({
          id: Type.Optional(Type.String({ description: 'Optional stable identifier for the task.' })),
          content: Type.String({ description: 'Concise description of the step.' }),
          status: Type.Union([
            Type.Literal('pending'),
            Type.Literal('in_progress'),
            Type.Literal('completed'),
          ]),
          activeForm: Type.Optional(
            Type.String({ description: 'Optional present-continuous text while in_progress.' }),
          ),
        }),
        { description: 'Full ordered list of checklist items.' },
      ),
    }),
    async execute(_toolCallId, rawParams) {
      const params = rawParams as {
        title?: string;
        todos: Array<{
          id?: string;
          content: string;
          status: TodoItemStatus;
          activeForm?: string;
        }>;
      };
      const items: TodoItem[] = (params.todos ?? [])
        .map((t, idx) => ({
          id: (t.id && t.id.trim()) || `todo_${idx + 1}`,
          content: String(t.content ?? '').trim(),
          status: normalizeTodoStatus(t.status),
          activeForm: t.activeForm?.trim() || undefined,
        }))
        .filter((t) => t.content.length > 0);
      return publishPlan(params.title, items);
    },
  };

  const updatePlanTool: AgentTool<TSchema> = {
    name: 'UpdatePlan',
    label: 'Update Plan',
    description:
      'Publish or update a structured multi-step execution plan checklist (pending | in_progress | completed) displayed live in the UI.',
    parameters: Type.Object({
      title: Type.Optional(Type.String({ description: 'Optional plan title.' })),
      explanation: Type.Optional(Type.String({ description: 'Optional brief note on plan changes.' })),
      steps: Type.Array(
        Type.Object({
          id: Type.Optional(Type.String()),
          step: Type.String({ description: 'Concise description of the step.' }),
          status: Type.Union([
            Type.Literal('pending'),
            Type.Literal('in_progress'),
            Type.Literal('completed'),
          ]),
        }),
        { description: 'Ordered list of plan steps.' },
      ),
    }),
    async execute(_toolCallId, rawParams) {
      const params = rawParams as {
        title?: string;
        explanation?: string;
        steps: Array<{ id?: string; step: string; status: TodoItemStatus }>;
      };
      const items: TodoItem[] = (params.steps ?? [])
        .map((s, idx) => ({
          id: (s.id && s.id.trim()) || `step_${idx + 1}`,
          content: String(s.step ?? '').trim(),
          status: normalizeTodoStatus(s.status),
        }))
        .filter((s) => s.content.length > 0);
      return publishPlan(params.title || params.explanation, items);
    },
  };

  const tools: AgentTool<TSchema>[] = [
    readTool,
    writeTool,
    editTool,
    multiEditTool,
    globTool,
    grepTool,
    bashTool,
    todoWriteTool,
    updatePlanTool,
  ];

  if (hooks?.enableWebTools !== false) {
    tools.push({
      name: 'WebSearch',
      label: 'Web Search',
      description:
        'Search the public web for up-to-date documentation, APIs, release notes, or error messages. Returns titled results with clickable source URLs.',
      parameters: Type.Object({
        query: Type.String({ description: 'Search query string.' }),
        max_results: Type.Optional(
          Type.Number({ description: 'Maximum number of results (default: 6, max: 12).', minimum: 1, maximum: 12 }),
        ),
      }),
      async execute(_toolCallId, rawParams, signal) {
        const params = rawParams as { query: string; max_results?: number };
        const items = await searchWeb(params.query, {
          maxResults: params.max_results ?? 6,
          signal,
          fetcher: hooks?.webFetcher,
        });
        if (items.length === 0) {
          return textResult(`No web results found for "${params.query}".`, { query: params.query, count: 0 });
        }
        const formatted = items
          .map(
            (item, idx) =>
              `${idx + 1}. [${item.title}](${item.url})${item.snippet ? `\n   ${item.snippet}` : ''}`,
          )
          .join('\n\n');
        return textResult(formatted, {
          query: params.query,
          count: items.length,
          urls: items.map((i) => i.url),
        });
      },
    });

    tools.push({
      name: 'WebFetch',
      label: 'Fetch Web Page',
      description:
        'Fetch and extract clean readable text from a public http(s) URL (strips HTML boilerplate/scripts). Use to read official docs, GitHub issues, or release pages.',
      parameters: Type.Object({
        url: Type.String({ description: 'Public http:// or https:// URL to fetch.' }),
        max_chars: Type.Optional(
          Type.Number({ description: 'Maximum characters to return (default: 16000).', minimum: 500, maximum: 40000 }),
        ),
      }),
      async execute(_toolCallId, rawParams, signal) {
        const params = rawParams as { url: string; max_chars?: number };
        const fetched = await fetchWebPage(params.url, {
          maxChars: params.max_chars,
          signal,
          fetcher: hooks?.webFetcher,
        });
        const header = [
          fetched.title ? `# ${fetched.title}` : undefined,
          `Source: ${fetched.url} (HTTP ${fetched.status}, ${fetched.contentType})`,
        ]
          .filter(Boolean)
          .join('\n');
        return textResult(`${header}\n\n${fetched.text}`, {
          url: fetched.url,
          title: fetched.title,
          status: fetched.status,
          truncated: fetched.truncated,
        });
      },
    });
  }

  if (hooks?.onRemember) {
    const onRemember = hooks.onRemember;
    tools.push({
      name: 'Remember',
      label: 'Save Memory',
      description:
        'Persist a durable rule or preference across future sessions. Use when the user explicitly asks you to remember something (e.g. "remember: ...", "记住：...") or when you discover a stable project convention worth keeping. Use scope="project" by default to save locally for this project on this machine. Use scope="user" only when the user asks for a preference across projects. Keep each entry to one concise, actionable sentence.',
      parameters: Type.Object({
        content: Type.String({ description: 'One concise, self-contained rule or preference.' }),
        scope: Type.Optional(
          Type.Union([Type.Literal('project'), Type.Literal('user')], {
            description: 'project (default): local to this project. user: all projects on this machine.',
          }),
        ),
      }),
      async execute(toolCallId, rawParams) {
        const params = rawParams as { content: string; scope?: 'project' | 'user' };
        const content = String(params.content ?? '').trim();
        if (!content) {
          throw new Error('content must not be empty.');
        }
        const scope = params.scope === 'user' ? 'user' : 'project';
        const saved = await onRemember(toolCallId, content, scope);
        return textResult(`Saved ${scope} memory to ${saved.source}: ${content}`, {
          memoryId: saved.id,
          scope,
        });
      },
    });
  }

  if (hooks?.onRecall) {
    const onRecall = hooks.onRecall;
    tools.push({
      name: 'RecallSessions',
      label: 'Recall Past Sessions',
      description:
        'Search earlier conversations in this workspace by keywords (error messages, file names, feature names) and return matching snippets. Use when the user refers to previous work or when past context would help.',
      parameters: Type.Object({
        query: Type.String({ description: 'Keywords to search for.' }),
        limit: Type.Optional(Type.Number({ description: 'Max sessions to return (default 5).', minimum: 1, maximum: 10 })),
      }),
      async execute(_toolCallId, rawParams) {
        const params = rawParams as { query: string; limit?: number };
        const text = await onRecall(String(params.query ?? ''), Math.floor(params.limit ?? 5));
        return textResult(text, { query: params.query });
      },
    });
  }

  if (hooks?.background) {
    const bg = hooks.background;
    tools.push({
      name: 'ReadBackgroundLogs',
      label: 'Read Background Logs',
      description:
        'Read recent output of a background process started with Bash run_in_background (e.g. to confirm a dev server is ready or inspect a crash). Omit id to list all background processes with status and ports.',
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: 'Background process id (e.g. bg_1a2b3c4d).' })),
        lines: Type.Optional(Type.Number({ description: 'Number of trailing lines (default 100).', minimum: 1, maximum: 2000 })),
        since_last_read: Type.Optional(Type.Boolean({ description: 'Only return lines produced since the previous read.' })),
      }),
      async execute(_toolCallId, rawParams) {
        const params = rawParams as { id?: string; lines?: number; since_last_read?: boolean };
        if (!params.id) {
          const list = bg.list();
          if (list.length === 0) return textResult('No background processes.', { count: 0 });
          const text = list
            .map(
              (p) =>
                `${p.id} · ${p.status}${p.exitCode !== undefined && p.exitCode !== null ? ` (code ${p.exitCode})` : ''}${p.ports.length ? ` · ports ${p.ports.join(', ')}` : ''} · ${p.command}`,
            )
            .join('\n');
          return textResult(text, { count: list.length });
        }
        const { text, info } = bg.readLogs(params.id, { lines: params.lines, sinceLastRead: params.since_last_read });
        if (!info) throw new Error(text);
        const header = `${info.id} · ${info.status}${info.exitCode !== undefined && info.exitCode !== null ? ` (code ${info.exitCode})` : ''}${info.ports.length ? ` · ports ${info.ports.join(', ')}` : ''} · ${info.command}`;
        return textResult(`${header}\n\n${truncateText(text, MAX_BASH_OUTPUT_CHARS).text || '(no output yet)'}`, { id: info.id, status: info.status });
      },
    });
    tools.push({
      name: 'KillBackgroundProcess',
      label: 'Stop Background Process',
      description: 'Stop a background process (and its whole process tree) by id.',
      parameters: Type.Object({
        id: Type.String({ description: 'Background process id.' }),
      }),
      async execute(_toolCallId, rawParams) {
        const params = rawParams as { id: string };
        const killed = bg.kill(params.id);
        const info = bg.get(params.id);
        if (!info) throw new Error(`No background process with id "${params.id}".`);
        return textResult(killed ? `Stopping ${params.id} (${info.command}).` : `${params.id} is not running (status: ${info.status}).`, { id: params.id, killed });
      },
    });
  }

  if (hooks?.onDispatchSubAgent) {
    const dispatch = hooks.onDispatchSubAgent;
    const formatSubAgentReport = (res: SubAgentInfo): string => {
      const dur = res.endedAt ? `${((res.endedAt - res.startedAt) / 1000).toFixed(1)}s` : 'running';
      const parts = [
        `### Sub-Agent "${res.title}" (${res.id}) — ${res.status} (${res.mode}, ${res.toolCallCount} tool calls, ${dur})`,
      ];
      if (res.changedFiles.length > 0) {
        parts.push(
          `Isolated worktree changes (${res.worktreeBranch ?? 'worktree'}): ${res.changedFiles.join(', ')} (user can review & merge from the Sub-Agents panel)`,
        );
      }
      if (res.error) parts.push(`Error: ${res.error}`);
      if (res.summary) parts.push(res.summary);
      return parts.join('\n');
    };

    const taskItemSchema = Type.Object({
      title: Type.String({ description: 'Short 2-5 word label for this sub-agent task.' }),
      goal: Type.String({ description: 'Self-contained prompt/instructions for the sub-agent.' }),
      mode: Type.Optional(
        Type.Union([Type.Literal('read-only'), Type.Literal('worktree')], {
          description:
            'read-only (default): parallel codebase research/review without editing files; worktree: isolated Git worktree for conflict-free parallel edits.',
        }),
      ),
      max_steps: Type.Optional(
        Type.Number({ description: 'Optional max tool steps for this sub-agent (default 20).', minimum: 4, maximum: 40 }),
      ),
    });

    tools.push({
      name: 'SubAgent',
      label: 'Dispatch Sub-Agent',
      description:
        'Spawn one or more isolated sub-agents concurrently in separate context windows so heavy exploration does not pollute the main conversation. Pass either (title + goal) or tasks[] for parallel fan-out. Use mode="worktree" for conflict-free parallel file modifications in isolated Git worktrees.',
      parameters: Type.Object({
        title: Type.Optional(Type.String({ description: 'Short label for a single sub-agent.' })),
        goal: Type.Optional(Type.String({ description: 'Self-contained goal for a single sub-agent.' })),
        mode: Type.Optional(
          Type.Union([Type.Literal('read-only'), Type.Literal('worktree')], {
            description: 'Execution mode for a single sub-agent (default: read-only).',
          }),
        ),
        max_steps: Type.Optional(Type.Number({ minimum: 4, maximum: 40 })),
        tasks: Type.Optional(
          Type.Array(taskItemSchema, {
            description: 'Multiple independent sub-agent tasks to run concurrently in parallel.',
          }),
        ),
      }),
      async execute(_toolCallId, rawParams, signal) {
        const params = rawParams as {
          title?: string;
          goal?: string;
          mode?: SubAgentMode;
          max_steps?: number;
          tasks?: Array<{ title: string; goal: string; mode?: SubAgentMode; max_steps?: number }>;
        };
        const queue =
          params.tasks && params.tasks.length > 0
            ? params.tasks
            : params.goal
              ? [{ title: params.title || 'Sub-Agent', goal: params.goal, mode: params.mode, max_steps: params.max_steps }]
              : [];
        if (queue.length === 0) {
          throw new Error('SubAgent requires either `goal` or non-empty `tasks[]`.');
        }
        const results = await Promise.all(
          queue.map((t) =>
            dispatch(
              {
                title: t.title,
                goal: t.goal,
                mode: t.mode === 'worktree' ? 'worktree' : 'read-only',
                maxSteps: t.max_steps,
              },
              signal,
            ),
          ),
        );
        const combined = results.map(formatSubAgentReport).join('\n\n---\n\n');
        return textResult(combined, {
          count: results.length,
          subAgents: results.map((r) => ({
            id: r.id,
            title: r.title,
            status: r.status,
            changedFiles: r.changedFiles,
          })),
        });
      },
    });
  }

  return tools;
}
