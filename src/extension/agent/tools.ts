import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentTool, AgentToolResult } from '@mariozechner/pi-agent-core';
import type { TSchema } from '@mariozechner/pi-ai';
import type { TaskPlanState, TodoItem, TodoItemStatus } from '../../shared/types.js';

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
  const readTool: AgentTool<TSchema> = {
    name: 'Read',
    label: 'Read File',
    description:
      'Read a text file from disk with line numbers. Supports optional 1-based line offset and limit (default 200 lines).',
    parameters: Type.Object({
      file_path: Type.String({ description: 'Absolute or workspace-relative path to the file.' }),
      offset: Type.Optional(
        Type.Number({ description: '1-based starting line number (default: 1).', minimum: 1 }),
      ),
      limit: Type.Optional(
        Type.Number({ description: 'Maximum number of lines to return (default: 200).', minimum: 1 }),
      ),
    }),
    async execute(_toolCallId, rawParams) {
      const params = rawParams as { file_path: string; offset?: number; limit?: number };
      const fullPath = resolveWorkspacePath(params.file_path, cwd);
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
      const formatted = slice
        .map((line, idx) => `${String(startLine + idx).padStart(width, ' ')} | ${line}`)
        .join('\n');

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
    }),
    async execute(_toolCallId, rawParams, signal, onUpdate) {
      const params = rawParams as { command: string; cwd?: string; timeout_ms?: number };
      const workdir = params.cwd ? resolveWorkspacePath(params.cwd, cwd) : cwd;
      const timeoutMs = Math.max(1000, Math.min(300_000, Math.floor(params.timeout_ms ?? 60_000)));

      const isWin = process.platform === 'win32';
      const shell = isWin
        ? process.env.COMSPEC || 'cmd.exe'
        : process.platform === 'darwin'
          ? '/bin/zsh'
          : '/bin/bash';
      const shellArgs = isWin ? ['/d', '/s', '/c', params.command] : ['-lc', params.command];

      return new Promise<AgentToolResult<Record<string, unknown>>>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('Command aborted before start.'));
          return;
        }

        const child = spawn(shell, shellArgs, {
          cwd: workdir,
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let output = '';
        let lastUpdateAt = 0;
        let timedOut = false;
        let aborted = false;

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
          try {
            child.kill('SIGTERM');
            setTimeout(() => {
              if (!child.killed) {
                try {
                  child.kill('SIGKILL');
                } catch {
                  // ignore
                }
              }
            }, 2000).unref();
          } catch {
            // ignore
          }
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

        child.once('error', (err) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        });

        child.once('close', (code) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);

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
    globTool,
    grepTool,
    bashTool,
    todoWriteTool,
    updatePlanTool,
  ];

  if (hooks?.onRemember) {
    const onRemember = hooks.onRemember;
    tools.push({
      name: 'Remember',
      label: 'Save Memory',
      description:
        'Persist a durable rule or preference across future sessions. Use when the user explicitly asks you to remember something (e.g. "remember: ...", "记住：...") or when you discover a stable project convention worth keeping. scope="project" saves to the repo MEMORY.md (shared with the team); scope="user" saves a personal preference across all workspaces. Keep each entry to one concise, actionable sentence.',
      parameters: Type.Object({
        content: Type.String({ description: 'One concise, self-contained rule or preference.' }),
        scope: Type.Optional(
          Type.Union([Type.Literal('project'), Type.Literal('user')], {
            description: 'project (default): repo convention; user: personal preference.',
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

  return tools;
}
