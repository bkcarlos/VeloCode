import * as os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { Type } from '@mariozechner/pi-ai';
import {
  BackgroundProcessManager,
  detectPorts,
  isLikelyDaemonCommand,
} from '../extension/agent/BackgroundProcessManager.js';
import { createCodingTools } from '../extension/agent/tools.js';

const SH = { shell: '/bin/sh', args: (c: string) => ['-c', c] };
const managers: BackgroundProcessManager[] = [];
afterEach(() => {
  while (managers.length) managers.pop()!.dispose();
});

function mgr(): BackgroundProcessManager {
  const m = new BackgroundProcessManager(SH);
  managers.push(m);
  return m;
}

async function waitFor(pred: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitFor timed out');
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const node = JSON.stringify(process.execPath);

describe('REQ-04 helpers', () => {
  it('recognizes common long-running commands', () => {
    for (const c of ['npm run dev', 'pnpm dev', 'yarn start', 'npx vite', 'next dev', 'docker compose up', 'python -m http.server 8000', 'tsc -w', 'uvicorn app:app --reload']) {
      expect(isLikelyDaemonCommand(c)).toBe(true);
    }
    for (const c of ['npm test', 'pnpm build', 'docker compose up -d', 'ls -la', 'vitest run', 'git status']) {
      expect(isLikelyDaemonCommand(c)).toBe(false);
    }
  });

  it('detects listening ports from typical dev-server output', () => {
    expect(detectPorts('  ➜  Local:   http://localhost:5173/')).toEqual([5173]);
    expect(detectPorts('Server listening on port 3000')).toEqual([3000]);
    expect(detectPorts('ready - started server on 0.0.0.0:8080, url: http://localhost:8080')).toContain(8080);
    expect(detectPorts('build finished in 1234ms')).toEqual([]);
  });
});

describe('REQ-04 BackgroundProcessManager', () => {
  it('runs a server in the background, detects its port, tails logs and kills the whole process tree', async () => {
    const m = mgr();
    const updates: number[] = [];
    m.onDidChange((list) => updates.push(list.length));
    // Parent shell spawns a grandchild that keeps running (classic orphan scenario)
    const script = `${node} -e "console.log('Local: http://localhost:5173/'); setInterval(()=>console.log('tick'),200)" & wait`;
    const info = m.start(script, os.tmpdir());
    expect(info.status).toBe('running');

    const ready = await m.waitForStartup(info.id, 5000);
    expect(ready?.ports).toEqual([5173]);
    await waitFor(() => m.readLogs(info.id).text.includes('tick'));
    const logs = m.readLogs(info.id, { lines: 50 });
    expect(logs.text).toContain('Local: http://localhost:5173/');
    expect(m.readLogs(info.id, { sinceLastRead: true }).text.split('\n').length).toBeLessThan(10);

    const pid = m.get(info.id)!.pid!;
    expect(isAlive(pid)).toBe(true);
    expect(m.kill(info.id)).toBe(true);
    await waitFor(() => m.get(info.id)?.status === 'killed');
    // The detached process group (shell + node grandchild) must be gone
    await waitFor(() => !isAlive(pid));
    const tick = m.readLogs(info.id).text.split('\n').length;
    await new Promise((r) => setTimeout(r, 500));
    expect(m.readLogs(info.id).text.split('\n').length).toBe(tick);
    expect(updates.length).toBeGreaterThan(0);
  });

  it('notifies on abnormal exit with a log tail, and killAll() reclaims everything', async () => {
    const m = mgr();
    const exits: Array<{ code: number | null | undefined; tail: string }> = [];
    m.onDidExitAbnormally((info, tail) => exits.push({ code: info.exitCode, tail }));
    const crash = m.start(`${node} -e "console.error('Error: EADDRINUSE :3000'); process.exit(2)"`, os.tmpdir());
    await waitFor(() => exits.length === 1);
    expect(exits[0].code).toBe(2);
    expect(exits[0].tail).toContain('EADDRINUSE');
    expect(m.get(crash.id)?.status).toBe('failed');

    const a = m.start(`${node} -e "setInterval(()=>{},1000)"`, os.tmpdir());
    const b = m.start(`${node} -e "setInterval(()=>{},1000)"`, os.tmpdir());
    await waitFor(() => Boolean(m.get(a.id)?.pid && m.get(b.id)?.pid));
    const pids = [m.get(a.id)!.pid!, m.get(b.id)!.pid!];
    expect(m.runningCount()).toBe(2);
    m.killAll();
    await waitFor(() => pids.every((p) => !isAlive(p)));
    expect(m.runningCount()).toBe(0);
  });
});

describe('REQ-04 Bash tool integration', () => {
  it('returns immediately for run_in_background and exposes ReadBackgroundLogs / KillBackgroundProcess', async () => {
    const m = mgr();
    const tools = createCodingTools(os.tmpdir(), Type, { background: m, sessionId: 'original' });
    const bash = tools.find((t) => t.name === 'Bash')!;
    const readLogs = tools.find((t) => t.name === 'ReadBackgroundLogs')!;
    const killTool = tools.find((t) => t.name === 'KillBackgroundProcess')!;

    const started = Date.now();
    const res = await bash.execute('call-1', {
      command: `${node} -e "console.log('listening on port 4321'); setInterval(()=>{},1000)"`,
      run_in_background: true,
    });
    expect(Date.now() - started).toBeLessThan(5000);
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain('Started background process');
    expect(text).toContain('4321');
    const id = (res.details as { backgroundId: string }).backgroundId;

    const otherTools = createCodingTools(os.tmpdir(), Type, { background: m, sessionId: 'new' });
    const otherList = await otherTools.find(t => t.name === 'ReadBackgroundLogs')!.execute('other', {});
    expect((otherList.content[0] as { text: string }).text).not.toContain(id);
    const list = await readLogs.execute('call-2', {});
    expect((list.content[0] as { text: string }).text).toContain(id);
    const logs = await readLogs.execute('call-3', { id });
    expect((logs.content[0] as { text: string }).text).toContain('listening on port 4321');

    await killTool.execute('call-4', { id });
    await waitFor(() => m.get(id)?.status === 'killed');
  });

  it('lets the user move a running foreground command to the background', async () => {
    const m = mgr();
    let mover: (() => string | undefined) | null = null;
    const tools = createCodingTools(os.tmpdir(), Type, {
      background: m,
      sessionId: 'original',
      onForegroundCommand: (_id, move) => {
        if (move) mover = move;
      },
    });
    const bash = tools.find((t) => t.name === 'Bash')!;
    const pending = bash.execute('fg-1', {
      command: `${node} -e "console.log('compiling...'); setInterval(()=>{},1000)"`,
      run_in_background: false,
      timeout_ms: 60_000,
    });
    await waitFor(() => mover !== null);
    await new Promise((r) => setTimeout(r, 300));
    const id = mover!();
    expect(id).toMatch(/^bg_/);
    const res = await pending;
    expect((res.content[0] as { text: string }).text).toContain('Moved to background');
    expect(m.get(id!)).toMatchObject({ status: 'running', sessionId: 'original' });
    await waitFor(() => m.readLogs(id!).text.includes('compiling'));
    expect((await m.restart(id!))?.sessionId).toBe('original');
  });
});
