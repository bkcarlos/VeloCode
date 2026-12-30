import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as crypto from 'node:crypto';
import type { BackgroundProcessInfo } from '../../shared/types.js';

/**
 * REQ-04: Background (non-blocking) command execution.
 *
 * Owns long-running processes (dev servers, watchers, long builds) started by the agent or moved
 * to the background by the user. Keeps a ring buffer of logs, detects listening ports from output,
 * notifies on abnormal exit and kills whole process trees on dispose to avoid orphans.
 */

const MAX_LOG_LINES = 2000;
const MAX_LOG_LINE_CHARS = 2000;
const TAIL_LINES_IN_INFO = 8;

/** Commands that typically never exit on their own (auto-routed to the background). */
const DAEMON_PATTERNS: RegExp[] = [
  /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|start|serve|watch|preview)\b/,
  /\b(vite|next|nuxt|astro|remix|svelte-kit)\s+(dev|start|preview)\b/,
  /(^|[\s;&|])vite(\s|$)/,
  /\bwebpack(-dev-server|\s+serve)\b/,
  /\bdocker[\s-]compose\s+up\b(?!.*\s(-d|--detach)\b)/,
  /\bpython3?\s+-m\s+http\.server\b/,
  /\b(flask\s+run|uvicorn|gunicorn|rails\s+s(erver)?|php\s+-S|hugo\s+server|jekyll\s+serve)\b/,
  /\b(nodemon|tsc\s+(-w|--watch)|jest\s+--watch|vitest(?!\s+run)\b(\s+--watch)?)\b/,
  /\b(ng\s+serve|expo\s+start|react-native\s+start|storybook\s+dev|http-server|live-server|serve\s+-s)\b/,
];

export function isLikelyDaemonCommand(command: string): boolean {
  const c = command.trim();
  if (!c || /\s(&&|\|\|)\s*$/.test(c)) return false;
  return DAEMON_PATTERNS.some((re) => re.test(c));
}

const PORT_PATTERNS: RegExp[] = [
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[\w.-]+):(\d{2,5})\b/gi,
  /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})\b/gi,
  /\b(?:listening|running|started|serving|available)\b[^\n]{0,40}?\bport\s*[:=]?\s*(\d{2,5})\b/gi,
  /\bport\s+(\d{2,5})\b[^\n]{0,20}\b(?:listening|open|ready)\b/gi,
];

export function detectPorts(text: string): number[] {
  const out = new Set<number>();
  for (const re of PORT_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const port = Number(m[1]);
      if (port >= 80 && port <= 65535) out.add(port);
    }
  }
  return Array.from(out);
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b\][^\u0007]*\u0007/g, '');
}

interface ManagedProcess {
  info: BackgroundProcessInfo;
  child?: ChildProcess;
  lines: string[];
  partial: string;
  readCursor: number;
  totalLines: number;
  killRequested: boolean;
}

export interface ShellSpec {
  shell: string;
  args: (command: string) => string[];
}

export function defaultShell(): ShellSpec {
  if (process.platform === 'win32') {
    return { shell: process.env.COMSPEC || 'cmd.exe', args: (c) => ['/d', '/s', '/c', c] };
  }
  return { shell: process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash', args: (c) => ['-lc', c] };
}

/** Kills a whole process tree (POSIX process group / Windows taskkill /T). */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

export class BackgroundProcessManager {
  private readonly procs = new Map<string, ManagedProcess>();
  private readonly listeners = new Set<(list: BackgroundProcessInfo[]) => void>();
  private readonly exitListeners = new Set<(info: BackgroundProcessInfo, tail: string) => void>();
  private emitTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly shell: ShellSpec = defaultShell()) {}

  onDidChange(listener: (list: BackgroundProcessInfo[]) => void): { dispose: () => void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Fires when a process exits abnormally (non-zero / crash) without being killed by the user. */
  onDidExitAbnormally(listener: (info: BackgroundProcessInfo, tail: string) => void): { dispose: () => void } {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  private scheduleEmit(immediate = false): void {
    const fire = () => {
      this.emitTimer = null;
      const list = this.list();
      for (const l of this.listeners) {
        try {
          l(list);
        } catch {
          // ignore
        }
      }
    };
    if (immediate) {
      if (this.emitTimer) clearTimeout(this.emitTimer);
      fire();
      return;
    }
    if (!this.emitTimer) this.emitTimer = setTimeout(fire, 250);
  }

  list(): BackgroundProcessInfo[] {
    return Array.from(this.procs.values())
      .map((p) => ({ ...p.info, ports: [...p.info.ports], lastLines: p.lines.slice(-TAIL_LINES_IN_INFO) }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  get(id: string): BackgroundProcessInfo | undefined {
    return this.list().find((p) => p.id === id);
  }

  private appendOutput(proc: ManagedProcess, chunk: Buffer | string): void {
    const text = stripAnsi(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    const combined = proc.partial + text;
    const parts = combined.split(/\r?\n|\r(?!\n)/);
    proc.partial = parts.pop() ?? '';
    for (const line of parts) this.pushLine(proc, line);
    // Detect ports also in the partial (prompts like "Local: http://localhost:5173/" may lack a newline)
    const ports = detectPorts(text);
    let changed = false;
    for (const port of ports) {
      if (!proc.info.ports.includes(port)) {
        proc.info.ports.push(port);
        changed = true;
      }
    }
    this.scheduleEmit(changed);
  }

  private pushLine(proc: ManagedProcess, line: string): void {
    proc.lines.push(line.length > MAX_LOG_LINE_CHARS ? `${line.slice(0, MAX_LOG_LINE_CHARS)}…` : line);
    proc.totalLines++;
    if (proc.lines.length > MAX_LOG_LINES) proc.lines.splice(0, proc.lines.length - MAX_LOG_LINES);
  }

  private attach(proc: ManagedProcess, child: ChildProcess): void {
    proc.child = child;
    proc.info.pid = child.pid;
    child.stdout?.on('data', (c: Buffer) => this.appendOutput(proc, c));
    child.stderr?.on('data', (c: Buffer) => this.appendOutput(proc, c));
    child.once('error', (err) => {
      this.pushLine(proc, `[velocode] failed to start: ${err.message}`);
      proc.info.status = 'failed';
      proc.info.endedAt = Date.now();
      this.scheduleEmit(true);
    });
    child.once('close', (code, signal) => {
      if (proc.partial) {
        this.pushLine(proc, proc.partial);
        proc.partial = '';
      }
      proc.info.exitCode = code;
      proc.info.signal = signal ?? undefined;
      proc.info.endedAt = Date.now();
      proc.child = undefined;
      if (proc.killRequested) {
        proc.info.status = 'killed';
      } else if (code === 0) {
        proc.info.status = 'exited';
      } else {
        proc.info.status = 'failed';
        const tail = proc.lines.slice(-60).join('\n');
        for (const l of this.exitListeners) {
          try {
            l({ ...proc.info, lastLines: proc.lines.slice(-TAIL_LINES_IN_INFO) }, tail);
          } catch {
            // ignore
          }
        }
      }
      this.scheduleEmit(true);
    });
  }

  start(command: string, cwd: string, origin: BackgroundProcessInfo['origin'] = 'agent', toolUseId?: string, sessionId?: string): BackgroundProcessInfo {
    const id = `bg_${crypto.randomUUID().slice(0, 8)}`;
    const proc: ManagedProcess = {
      info: { id, sessionId, command, cwd, status: 'running', startedAt: Date.now(), ports: [], lastLines: [], origin, toolUseId },
      lines: [],
      partial: '',
      readCursor: 0,
      totalLines: 0,
      killRequested: false,
    };
    this.procs.set(id, proc);
    const child = spawn(this.shell.shell, this.shell.args(command), {
      cwd,
      env: { ...process.env, FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    this.attach(proc, child);
    this.scheduleEmit(true);
    return { ...proc.info };
  }

  /** Adopts an already-running foreground child (user clicked "Move to background"). */
  adopt(child: ChildProcess, command: string, cwd: string, existingOutput: string, toolUseId?: string, sessionId?: string): BackgroundProcessInfo {
    const id = `bg_${crypto.randomUUID().slice(0, 8)}`;
    const proc: ManagedProcess = {
      info: { id, sessionId, command, cwd, status: 'running', startedAt: Date.now(), ports: [], lastLines: [], origin: 'user', toolUseId },
      lines: [],
      partial: '',
      readCursor: 0,
      totalLines: 0,
      killRequested: false,
    };
    this.procs.set(id, proc);
    if (existingOutput) this.appendOutput(proc, `${existingOutput}\n`);
    this.attach(proc, child);
    this.scheduleEmit(true);
    return { ...proc.info };
  }

  /** Waits briefly for early output (or exit) so the agent gets immediate startup feedback. */
  async waitForStartup(id: string, ms = 2500): Promise<BackgroundProcessInfo | undefined> {
    const started = Date.now();
    while (Date.now() - started < ms) {
      const proc = this.procs.get(id);
      if (!proc) return undefined;
      if (proc.info.status !== 'running' || proc.info.ports.length > 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return this.get(id);
  }

  readLogs(id: string, opts: { lines?: number; sinceLastRead?: boolean } = {}): { text: string; info?: BackgroundProcessInfo } {
    const proc = this.procs.get(id);
    if (!proc) return { text: `No background process with id "${id}".` };
    let lines: string[];
    if (opts.sinceLastRead) {
      const newCount = Math.max(0, proc.totalLines - proc.readCursor);
      lines = proc.lines.slice(-Math.min(newCount, proc.lines.length));
    } else {
      lines = proc.lines.slice(-Math.max(1, Math.min(MAX_LOG_LINES, opts.lines ?? 100)));
    }
    proc.readCursor = proc.totalLines;
    const all = proc.partial ? [...lines, proc.partial] : lines;
    return { text: all.join('\n'), info: this.get(id) };
  }

  kill(id: string): boolean {
    const proc = this.procs.get(id);
    if (!proc || !proc.child || proc.info.status !== 'running') return false;
    proc.killRequested = true;
    const child = proc.child;
    killProcessTree(child, 'SIGTERM');
    setTimeout(() => {
      if (proc.child === child) killProcessTree(child, 'SIGKILL');
    }, 3000).unref?.();
    return true;
  }

  async restart(id: string): Promise<BackgroundProcessInfo | undefined> {
    const proc = this.procs.get(id);
    if (!proc) return undefined;
    if (proc.child) {
      const child = proc.child;
      const closed = new Promise<void>((r) => child.once('close', () => r()));
      this.kill(id);
      await Promise.race([closed, new Promise((r) => setTimeout(r, 4000))]);
    }
    this.procs.delete(id);
    return this.start(proc.info.command, proc.info.cwd, proc.info.origin, proc.info.toolUseId, proc.info.sessionId);
  }

  remove(id: string): boolean {
    const proc = this.procs.get(id);
    if (!proc) return false;
    if (proc.info.status === 'running') this.kill(id);
    this.procs.delete(id);
    this.scheduleEmit(true);
    return true;
  }

  runningCount(): number {
    return Array.from(this.procs.values()).filter((p) => p.info.status === 'running').length;
  }

  /** Kills every managed process tree (workspace switch / extension dispose). */
  killAll(): void {
    for (const proc of this.procs.values()) {
      if (proc.child && proc.info.status === 'running') {
        proc.killRequested = true;
        killProcessTree(proc.child, 'SIGKILL');
      }
    }
  }

  dispose(): void {
    this.killAll();
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.listeners.clear();
    this.exitListeners.clear();
  }
}
