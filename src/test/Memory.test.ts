import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from '@mariozechner/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, defaultValue: unknown) => defaultValue,
    }),
  },
}));

import type { ExtensionEventMessage } from '../shared/protocol.js';
import type { ChatMessage, ModelProfile, SessionDetail } from '../shared/types.js';
import { AgentRunner } from '../extension/agent/AgentRunner.js';
import { PolicyEngine } from '../extension/agent/PolicyEngine.js';
import { MemoryManager, parseBullets } from '../extension/memory/MemoryManager.js';

class MemStore {
  private data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
}

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function makeWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req13-'));
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req13-user-'));
  tempDirs.push(root, userDir);
  await fs.writeFile(path.join(root, 'CLAUDE.md'), '# Team Rules\n\nAlways use pnpm.\n', 'utf8');
  await fs.mkdir(path.join(root, 'packages', 'api'), { recursive: true });
  await fs.writeFile(path.join(root, 'packages', 'api', 'AGENTS.md'), 'API handlers must validate input with zod.\n', 'utf8');
  await fs.mkdir(path.join(root, 'node_modules', 'x'), { recursive: true });
  await fs.writeFile(path.join(root, 'node_modules', 'x', 'AGENTS.md'), 'ignored\n', 'utf8');
  await fs.mkdir(path.join(root, '.velo', 'rules'), { recursive: true });
  await fs.writeFile(path.join(root, '.velo', 'rules', 'style.md'), 'Prefer named exports.\n', 'utf8');
  const mgr = new MemoryManager({
    getRoots: () => [root],
    userDir,
    projectStore: new MemStore(),
  });
  return { root, userDir, mgr };
}

describe('parseBullets', () => {
  it('parses top-level bullets with continuation lines and skips headings', () => {
    const md = '# Title\n\nintro\n\n- first rule\n- second rule\n  continued here\n* third\n\n```\n- not a bullet\n```\n';
    expect(parseBullets(md).map((b) => b.content)).toEqual(['first rule', 'second rule\ncontinued here', 'third']);
  });
});

describe('REQ-13 MemoryManager', () => {
  it('auto-discovers CLAUDE.md / AGENTS.md (incl. nested, skipping node_modules) and .velo/rules', async () => {
    const { mgr } = await makeWorkspace();
    const items = await mgr.list(true);
    const sources = items.map((i) => i.source).sort();
    expect(sources).toEqual(['.velo/rules/style.md', 'CLAUDE.md', 'packages/api/AGENTS.md']);
    const nested = items.find((i) => i.source === 'packages/api/AGENTS.md');
    expect(nested?.appliesTo).toBe('packages/api');
    expect(items.find((i) => i.source === 'CLAUDE.md')?.title).toBe('Team Rules');
  });

  it('isolates same-named projects and machines and invalidates cached entries when switching roots', async () => {
    const { root, userDir } = await makeWorkspace();
    const a = path.join(root, 'a', 'demo');
    const b = path.join(root, 'b', 'demo');
    await Promise.all([a, b].map(dir => fs.mkdir(dir, { recursive: true })));
    let current: string | undefined = a;
    const create = (dir: string) => new MemoryManager({
      getRoots: () => current ? [current] : [], userDir: dir,
      projectStore: new MemStore(),
    });
    const legacy = path.join(userDir, 'preferences.md');
    await fs.writeFile(legacy, '- Global preference\n');
    const mgr = create(userDir);
    const first = await mgr.ensureFile();
    expect(first).toMatch(/projects[/\\]demo-[a-f0-9]+[/\\]MEMORY.md$/);
    expect((await mgr.list())).toHaveLength(0);
    const note = await mgr.add('Local rule');
    expect((await mgr.buildPromptBlock()).block).not.toContain('Global preference');
    await mgr.update(note.id, { enabled: false });
    current = b;
    expect(await mgr.list()).toEqual([]);
    expect((await mgr.buildPromptBlock()).block).toBe('');
    expect(await mgr.ensureFile()).not.toBe(first);
    const other = await mgr.add('Local rule');
    expect(other.id).not.toBe(note.id);
    expect(other.enabled).toBe(true);
    await mgr.remove(note.id);
    expect((await mgr.list()).some(i => i.id === other.id)).toBe(true);
    current = a;
    const reopened = create(userDir);
    expect(await reopened.ensureFile()).toBe(first);
    expect((await reopened.buildPromptBlock()).block).toContain('Local rule');
    const secondMachine = create(path.join(userDir, 'other-machine'));
    expect(await secondMachine.ensureFile()).not.toBe(first);
    expect(await secondMachine.list()).toEqual([]);
    current = undefined;
    expect(await mgr.ensureFile()).toBeUndefined();
    await expect(mgr.add('No project')).rejects.toThrow('No workspace');
    expect(await fs.readFile(legacy, 'utf8')).toBe('- Global preference\n');
    expect(await mgr.list()).toEqual([]);
    expect((await mgr.buildPromptBlock()).block).toBe('');
  });

  it('shares local entries across Git subdirectories and linked worktrees, but not separate clones', async () => {
    const { root, userDir, mgr } = await makeWorkspace();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'init');
    const worktree = path.join(userDir, 'checkout');
    const clone = path.join(userDir, 'clone');
    git('worktree', 'add', '--detach', worktree);
    git('clone', root, clone);
    const file = await mgr.ensureFile();
    const rule = await mgr.add('Run tests');
    const managerFor = (dir: string) => new MemoryManager({
      getRoots: () => [dir], userDir, projectStore: new MemStore(),
    });
    expect(await managerFor(path.join(root, 'packages/api')).getProjectMemoryPath()).toBe(file);
    expect(await managerFor(worktree).getProjectMemoryPath()).toBe(file);
    expect(await managerFor(worktree).resolveSourcePath(rule.id)).toMatchObject({ path: file });
    expect(await managerFor(clone).getProjectMemoryPath()).not.toBe(file);
    const fake = path.join(userDir, 'unrelated');
    await fs.mkdir(fake);
    await fs.copyFile(path.join(worktree, '.git'), path.join(fake, '.git'));
    expect(await managerFor(fake).getProjectMemoryPath()).not.toBe(file);
  });

  it('leaves repository MEMORY.md untouched and out of local prompts', async () => {
    const { root, mgr } = await makeWorkspace();
    const legacy = path.join(root, 'MEMORY.md');
    await fs.writeFile(legacy, '- Team note');
    const file = await mgr.ensureFile();
    await mgr.add('Private note');
    const { block } = await mgr.buildPromptBlock();
    expect(block).not.toContain('Team note');
    expect(block).toContain('Private note');
    expect(await fs.readFile(legacy, 'utf8')).toBe('- Team note');
    expect(await fs.readFile(file!, 'utf8')).toContain('Private note');
  });

  it('adds, edits, disables and removes entries; prompt block reflects state immediately', async () => {
    const { root, mgr } = await makeWorkspace();
    const proj = await mgr.add('Run vitest before committing');
    const preference = await mgr.add('Reply in Chinese');
    expect(proj.kind).toBe('entry');
    await expect(fs.access(path.join(root, 'MEMORY.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    const file = (await mgr.getState()).projectFile!;
    expect(await mgr.resolveSourcePath(proj.id)).toEqual({ path: file, line: 5 });
    expect(await mgr.resolveSourcePath('project:CLAUDE.md')).toEqual({ path: path.join(root, 'CLAUDE.md') });
    expect(await fs.readFile((await mgr.getProjectMemoryPath())!, 'utf8')).toContain('- Run vitest before committing');

    let { block, summary } = await mgr.buildPromptBlock();
    expect(summary).toMatchObject({ projectCount: 5 });
    expect(block).toContain('Run vitest before committing');
    expect(block).toContain('Reply in Chinese');
    expect(block).toContain('From packages/api/AGENTS.md (applies when working under packages/api/)');

    // Session-level exclusion
    ({ block } = await mgr.buildPromptBlock([preference.id]));
    expect(block).not.toContain('Reply in Chinese');

    // Project disable
    await mgr.update(proj.id, { enabled: false });
    ({ block } = await mgr.buildPromptBlock());
    expect(block).not.toContain('Run vitest before committing');

    // Edit keeps disabled state on the new id
    const edited = await mgr.update(proj.id, { content: 'Run pnpm test before committing' });
    expect(edited?.enabled).toBe(false);
    await mgr.update(edited!.id, { enabled: true });
    ({ block } = await mgr.buildPromptBlock());
    expect(block).toContain('Run pnpm test before committing');

    await mgr.remove(edited!.id);
    expect(await fs.readFile((await mgr.getProjectMemoryPath())!, 'utf8')).not.toContain('pnpm test');
    await expect(mgr.remove((await mgr.list()).find((i) => i.source === 'CLAUDE.md')!.id)).rejects.toThrow();
  });
});

function makeStream(msg: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'start', partial: msg });
  stream.push({ type: 'done', reason: msg.stopReason as 'stop', message: msg });
  stream.end(msg);
  return stream;
}

function assistant(model: Model<Api>, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  };
}

describe('REQ-13 AgentRunner memory integration', () => {
  it('loads CLAUDE.md/AGENTS.md into the system prompt and saves "remember" via the Remember tool with an inline notice', async () => {
    const { root, mgr } = await makeWorkspace();
    const events: ExtensionEventMessage[] = [];
    const prompts: string[] = [];
    let call = 0;
    const session: SessionDetail = {
      id: 's1',
      title: 't',
      workspaceKey: 'k',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messageCount: 0,
      messages: [],
      agentMessages: [],
    };
    const profile: ModelProfile = { id: 'p', name: 'p', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', modelId: 'claude-sonnet-4-5' };
    const runner = new AgentRunner(
      { resolveActiveProfile: async () => ({ profile, apiKey: 'k' }) } as never,
      new PolicyEngine({ approvalMode: 'silent-safe' }),
      { captureBeforeEdit: async () => {}, recordAfterEdit: async () => null } as never,
      {
        getActiveSession: () => session,
        listSessions: async () => [session],
        appendMessage: async (m: ChatMessage) => {
          session.messages.push(m);
          return session;
        },
        updateMessage: async (id: string, fn: (m: ChatMessage) => void) => {
          const t = session.messages.find((m) => m.id === id);
          if (t) fn(t);
        },
        saveAgentMessages: async () => {},
        saveActivePlan: async () => {},
        searchSessions: async () => [],
      } as never,
      {
        getWorkspaceRoots: () => [root],
        buildPromptWithContext: (text: string) => ({ prompt: text, labels: [] }),
        toRelativePath: (abs: string) => path.relative(root, abs),
      } as never,
      { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
      (e) => events.push(e),
      {
        budgetOverride: () => ({ mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 }),
        thinkingPrefsOverride: () => ({ reasoningEffort: 'off', displayMode: 'auto-collapse' }),
        streamFnOverride: (model: Model<Api>, ctx: Context) => {
          call += 1;
          prompts.push(ctx.systemPrompt ?? '');
          if (call === 1) {
            return makeStream(
              assistant(
                model,
                [
                  { type: 'text', text: 'Saving that preference.' },
                  { type: 'toolCall', id: 'r1', name: 'Remember', arguments: { content: 'Use 2-space indentation' } },
                ],
                'toolUse',
              ),
            ) as never;
          }
          return makeStream(assistant(model, [{ type: 'text', text: 'Noted.' }], 'stop')) as never;
        },
      },
    );
    runner.setMemoryManager(mgr);

    await runner.sendMessage('记住：使用 2 空格缩进');
    const start = Date.now();
    while (!events.some((e) => e.kind === 'event:assistantDone') && Date.now() - start < 10_000) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(prompts[0]).toContain('Always use pnpm.');
    expect(prompts[0]).toContain('API handlers must validate input with zod.');
    expect(prompts[0]).toContain('Remember');
    expect(prompts[0]).not.toContain('Use 2-space indentation');

    // The memory saved in turn 1 is loaded into the system prompt of the next turn
    const doneBefore = events.filter((e) => e.kind === 'event:assistantDone').length;
    await runner.sendMessage('格式化一下代码');
    const start2 = Date.now();
    while (events.filter((e) => e.kind === 'event:assistantDone').length === doneBefore && Date.now() - start2 < 10_000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(prompts[2]).toContain('Use 2-space indentation');

    const saved = events.find((e) => e.kind === 'event:memorySaved');
    expect(saved).toBeDefined();
    expect(events.some((e) => e.kind === 'event:memoryUpdated')).toBe(true);
    expect(await fs.readFile((await mgr.getProjectMemoryPath())!, 'utf8')).toContain('- Use 2-space indentation');
    const assistantMsg = session.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.memoryNotices?.[0]).toMatchObject({ toolUseId: 'r1', scope: 'project', content: 'Use 2-space indentation' });
  });
});
