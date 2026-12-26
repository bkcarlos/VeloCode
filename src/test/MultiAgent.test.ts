import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { Type } from '@mariozechner/pi-ai';
import { afterEach, describe, expect, it } from 'vitest';
import { SubAgentManager } from '../extension/agent/SubAgentManager.js';
import { createCodingTools } from '../extension/agent/tools.js';

const execFileAsync = promisify(execFile);
const tmpDirs: string[] = [];
const managers: SubAgentManager[] = [];

async function makeTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vc-subagent-git-'));
  tmpDirs.push(dir);
  await execFileAsync('git', ['init'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@velocode.dev'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'VeloCode Test'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'shared.txt'), 'original\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

afterEach(async () => {
  while (managers.length > 0) {
    await managers.pop()!.dispose();
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('REQ-05 Multi-Agent Parallel Collaboration & Git Worktree Isolation', () => {
  it('pauses independently, resumes, and releases paused runners on cancellation', async () => {
    const manager = new SubAgentManager();
    managers.push(manager);
    const start = (title: string) => manager.runSubAgent({ title, goal: title, mode: 'read-only', workspaceRoot: '.' },
      async ctx => {
        manager.setPaused(ctx.id, true);
        await ctx.waitUntilRunning();
        return 'done';
      });
    const a = start('a'), b = start('b');
    const id = (title: string) => manager.list().find(item => item.title === title)!.id;
    expect(manager.setPaused(id('a'), false)).toBe(true);
    expect((await a).status).toBe('completed');
    expect(manager.get(id('b'))?.paused).toBe(true);
    expect(manager.cancel(id('b'))).toBe(true);
    expect((await b).status).toBe('aborted');
  });

  it('runs 3+ sub-agents concurrently with isolated contexts and Git worktree write isolation', async () => {
    const repoDir = await makeTempGitRepo();
    const updates: number[] = [];
    const manager = new SubAgentManager((list) => updates.push(list.length));
    managers.push(manager);

    let maxConcurrent = 0;
    let currentRunning = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => {
      releaseBarrier = r;
    });

    const tools = createCodingTools(repoDir, Type, {
      onDispatchSubAgent: async (task, signal) =>
        manager.runSubAgent(
          {
            title: task.title,
            goal: task.goal,
            mode: task.mode,
            workspaceRoot: repoDir,
          },
          async (ctx) => {
            currentRunning += 1;
            maxConcurrent = Math.max(maxConcurrent, currentRunning);
            if (currentRunning === 3) releaseBarrier();
            ctx.onToolCall();
            ctx.onLog({ timestamp: Date.now(), kind: 'tool', label: 'Read' });
            await barrier;

            if (ctx.mode === 'worktree') {
              const outFile = task.title.includes('Frontend') ? 'frontend.ts' : 'backend.ts';
              await fs.writeFile(path.join(ctx.cwd, outFile), `// written by ${task.title}\n`, 'utf8');
              await fs.writeFile(path.join(ctx.cwd, 'shared.txt'), `modified by ${task.title}\n`, 'utf8');
            }

            currentRunning -= 1;
            return `Concise summary for ${task.title}`;
          },
          signal,
        ),
    });

    const subAgentTool = tools.find((t) => t.name === 'SubAgent')!;
    const res = await subAgentTool.execute('tc_sub', {
      tasks: [
        { title: 'Audit Security', goal: 'Read files only', mode: 'read-only' },
        { title: 'Build Frontend', goal: 'Create frontend.ts', mode: 'worktree' },
        { title: 'Build Backend', goal: 'Create backend.ts', mode: 'worktree' },
      ],
    });

    expect(maxConcurrent).toBe(3);
    const reportText = res.content[0].type === 'text' ? res.content[0].text : '';
    expect(reportText).toContain('Concise summary for Audit Security');
    expect(reportText).toContain('frontend.ts');
    expect(reportText).toContain('backend.ts');

    // Main workspace was NOT mutated during concurrent worktree runs (zero conflict!)
    expect(await fs.readFile(path.join(repoDir, 'shared.txt'), 'utf8')).toBe('original\n');

    const all = manager.list();
    expect(all).toHaveLength(3);
    const fe = all.find((a) => a.title === 'Build Frontend')!;
    const be = all.find((a) => a.title === 'Build Backend')!;
    expect(fe.worktreeStatus).toBe('active');
    expect(be.worktreeStatus).toBe('active');
    expect(fe.changedFiles).toContain('frontend.ts');
    expect(be.changedFiles).toContain('backend.ts');

    // Merge Frontend worktree into main workspace
    const merged = await manager.mergeWorktree(fe.id);
    expect(merged.merged).toBe(true);
    expect(merged.files).toContain('frontend.ts');
    expect(await fs.readFile(path.join(repoDir, 'frontend.ts'), 'utf8')).toContain('Build Frontend');
    expect(manager.get(fe.id)?.worktreeStatus).toBe('merged');

    // Discard Backend worktree cleanly
    const discarded = await manager.discardWorktree(be.id);
    expect(discarded).toBe(true);
    expect(manager.get(be.id)?.worktreeStatus).toBe('discarded');
    await expect(fs.access(path.join(repoDir, 'backend.ts'))).rejects.toThrow();

    // Clear finished agents
    expect(manager.clearFinished()).toHaveLength(0);
    expect(updates.length).toBeGreaterThan(0);
  });

  it('supports cancelling a running sub-agent individually', async () => {
    const repoDir = await makeTempGitRepo();
    const manager = new SubAgentManager();
    managers.push(manager);

    let capturedId = '';
    const runPromise = manager.runSubAgent(
      { title: 'Slow Researcher', goal: 'Wait forever', mode: 'read-only', workspaceRoot: repoDir },
      async (ctx) => {
        capturedId = ctx.id;
        return new Promise<string>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new Error('Aborted')));
        });
      },
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(manager.cancel(capturedId)).toBe(true);

    const finished = await runPromise;
    expect(finished.status).toBe('aborted');
  });
});
