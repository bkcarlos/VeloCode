import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ToolHookConfig } from '../../shared/types.js';

export interface ToolHookExecutionResult {
  blocked: boolean;
  reason?: string;
  notes: string[];
}

const DEFAULT_HOOK_TIMEOUT_MS = 15_000;
const MAX_HOOK_OUTPUT = 2000;

export function matchesToolHook(toolMatcher: string, toolName: string): boolean {
  const m = toolMatcher.trim();
  if (!m || m === '*') return true;
  try {
    const re = new RegExp(`^(?:${m})$`, 'i');
    return re.test(toolName);
  } catch {
    return m
      .split(/[,|]/)
      .map((s) => s.trim().toLowerCase())
      .includes(toolName.toLowerCase());
  }
}

export async function loadWorkspaceHooks(workspaceRoot?: string): Promise<ToolHookConfig[]> {
  if (!workspaceRoot) return [];
  const hooksFile = path.join(workspaceRoot, '.velo', 'hooks.json');
  try {
    const raw = await fs.readFile(hooksFile, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { hooks?: unknown[] }).hooks)
        ? (parsed as { hooks: unknown[] }).hooks
        : [];
    return list
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .filter(
        (item) =>
          (item.event === 'beforeToolCall' || item.event === 'afterToolCall') &&
          typeof item.command === 'string' &&
          item.command.trim().length > 0,
      )
      .map((item, idx) => ({
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `ws-hook-${idx + 1}`,
        event: item.event as 'beforeToolCall' | 'afterToolCall',
        toolMatcher: typeof item.toolMatcher === 'string' ? item.toolMatcher : '*',
        command: String(item.command),
        enabled: item.enabled !== false,
        timeoutMs: typeof item.timeoutMs === 'number' ? item.timeoutMs : undefined,
      }));
  } catch {
    return [];
  }
}

function runSingleHookCommand(
  hook: ToolHookConfig,
  cwd: string,
  envExtra: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ code: number; output: string }> {
  const timeoutMs = Math.max(1000, Math.min(60_000, hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS));
  const isWin = process.platform === 'win32';
  const shell = isWin
    ? process.env.COMSPEC || 'cmd.exe'
    : process.platform === 'darwin'
      ? '/bin/zsh'
      : '/bin/bash';
  const args = isWin ? ['/d', '/s', '/c', hook.command] : ['-lc', hook.command];

  return new Promise((resolve) => {
    const child = spawn(shell, args, {
      cwd,
      env: { ...process.env, ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const onData = (buf: Buffer | string) => {
      if (output.length < MAX_HOOK_OUTPUT * 2) {
        output += typeof buf === 'string' ? buf : buf.toString('utf8');
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    let done = false;
    const finish = (code: number, extra?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const merged = [output.trim(), extra].filter(Boolean).join('\n').slice(0, MAX_HOOK_OUTPUT);
      resolve({ code, output: merged });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(124, `Hook "${hook.id}" timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }, timeoutMs);

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(130, 'Hook aborted.');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.once('error', (err) => finish(1, err.message));
    child.once('close', (code) => finish(code ?? 0));
  });
}

/**
 * Runs matching `beforeToolCall` or `afterToolCall` hooks (merging global config + `.velo/hooks.json`).
 * - A non-zero `beforeToolCall` hook blocks the tool call and returns its output as the block reason.
 * - `afterToolCall` hooks collect concise output/warnings so lint/typecheck errors surface to the model.
 */
export async function runToolHooks(
  event: 'beforeToolCall' | 'afterToolCall',
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  configuredHooks: ToolHookConfig[] = [],
  signal?: AbortSignal,
): Promise<ToolHookExecutionResult> {
  const wsHooks = await loadWorkspaceHooks(cwd);
  const allHooks = [...configuredHooks, ...wsHooks].filter(
    (h) => h.enabled && h.event === event && h.command.trim() && matchesToolHook(h.toolMatcher, toolName),
  );
  if (allHooks.length === 0) {
    return { blocked: false, notes: [] };
  }

  const filePath =
    (typeof input.file_path === 'string' && input.file_path) ||
    (typeof input.path === 'string' && input.path) ||
    '';

  const envExtra: Record<string, string> = {
    VELOCODE_HOOK_EVENT: event,
    VELOCODE_TOOL_NAME: toolName,
    VELOCODE_TOOL_PATH: filePath,
    VELOCODE_TOOL_INPUT: JSON.stringify(input).slice(0, 4000),
  };

  const notes: string[] = [];
  for (const hook of allHooks) {
    const res = await runSingleHookCommand(hook, cwd, envExtra, signal);
    if (event === 'beforeToolCall' && res.code !== 0) {
      return {
        blocked: true,
        reason: res.output || `Blocked by beforeToolCall hook "${hook.id}" (exit ${res.code}).`,
        notes,
      };
    }
    if (res.code !== 0 || res.output) {
      const label = res.code !== 0 ? `[Hook ${hook.id} failed (exit ${res.code})]` : `[Hook ${hook.id}]`;
      notes.push(res.output ? `${label} ${res.output}` : label);
    }
  }

  return { blocked: false, notes };
}
