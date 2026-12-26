import * as crypto from 'node:crypto';
import type { Agent, AgentEvent, AgentTool } from '@mariozechner/pi-agent-core';
import type { Api, Model, TSchema } from '@mariozechner/pi-ai';
import type {
  SubAgentInfo,
  SubAgentLogEntry,
  SubAgentMode,
} from '../../shared/types.js';
import { GitWorktreeManager, type WorktreeHandle } from './GitWorktreeManager.js';

export interface SubAgentRunRequest {
  title: string;
  goal: string;
  mode: SubAgentMode;
  workspaceRoot: string;
  maxSteps?: number;
}

export interface SubAgentExecutionContext {
  id: string;
  cwd: string;
  mode: SubAgentMode;
  goal: string;
  signal: AbortSignal;
  waitUntilRunning: () => Promise<void>;
  onLog: (entry: SubAgentLogEntry) => void;
  onToolCall: () => void;
}

export type SubAgentRunnerFn = (ctx: SubAgentExecutionContext) => Promise<string>;

interface ManagedSubAgent {
  info: SubAgentInfo;
  controller: AbortController;
  gate?: { wait: Promise<void>; release: () => void };
  worktree?: WorktreeHandle;
}

const MAX_LOGS_PER_SUBAGENT = 80;
const MAX_STORED_SUBAGENTS = 30;

/**
 * Manages concurrent isolated sub-agents with independent context windows and optional Git Worktree
 * isolation for conflict-free parallel writes (REQ-05).
 */
export class SubAgentManager {
  private readonly agents = new Map<string, ManagedSubAgent>();
  readonly worktrees = new GitWorktreeManager();

  constructor(private readonly onChange?: (list: SubAgentInfo[]) => void) {}

  list(): SubAgentInfo[] {
    return Array.from(this.agents.values())
      .map((entry) => ({
        ...entry.info,
        changedFiles: [...entry.info.changedFiles],
        logs: [...entry.info.logs],
      }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  get(id: string): SubAgentInfo | undefined {
    const entry = this.agents.get(id);
    return entry ? { ...entry.info, changedFiles: [...entry.info.changedFiles], logs: [...entry.info.logs] } : undefined;
  }

  private emit(): void {
    this.onChange?.(this.list());
  }

  private pruneOld(): void {
    if (this.agents.size <= MAX_STORED_SUBAGENTS) return;
    const finished = Array.from(this.agents.values())
      .filter((a) => a.info.status !== 'running' && a.info.worktreeStatus !== 'active')
      .sort((a, b) => a.info.startedAt - b.info.startedAt);
    while (this.agents.size > MAX_STORED_SUBAGENTS && finished.length > 0) {
      const oldest = finished.shift()!;
      this.agents.delete(oldest.info.id);
    }
  }

  async runSubAgent(
    request: SubAgentRunRequest,
    runner: SubAgentRunnerFn,
    parentSignal?: AbortSignal,
  ): Promise<SubAgentInfo> {
    const id = `sub_${crypto.randomUUID().slice(0, 8)}`;
    const controller = new AbortController();

    const onParentAbort = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    const info: SubAgentInfo = {
      id,
      title: request.title.trim() || request.goal.slice(0, 48),
      goal: request.goal,
      mode: request.mode,
      status: 'running',
      startedAt: Date.now(),
      toolCallCount: 0,
      worktreeStatus: 'none',
      changedFiles: [],
      logs: [],
    };

    const managed: ManagedSubAgent = { info, controller };
    const release = () => {
      managed.gate?.release();
      managed.gate = undefined;
      info.paused = false;
    };
    controller.signal.addEventListener('abort', release, { once: true });
    this.agents.set(id, managed);
    this.pruneOld();
    this.emit();

    const pushLog = (entry: SubAgentLogEntry) => {
      info.logs.push(entry);
      if (info.logs.length > MAX_LOGS_PER_SUBAGENT) {
        info.logs.splice(0, info.logs.length - MAX_LOGS_PER_SUBAGENT);
      }
      this.emit();
    };

    let effectiveCwd = request.workspaceRoot;
    let worktree: WorktreeHandle | undefined;

    try {
      if (request.mode === 'worktree') {
        const isRepo = await this.worktrees.isGitRepo(request.workspaceRoot);
        if (isRepo) {
          worktree = await this.worktrees.createWorktree(request.workspaceRoot, info.title);
          managed.worktree = worktree;
          effectiveCwd = worktree.worktreePath;
          info.worktreePath = worktree.worktreePath;
          info.worktreeBranch = worktree.branchName;
          info.worktreeStatus = 'active';
          pushLog({
            timestamp: Date.now(),
            kind: 'info',
            label: `Isolated Git worktree ready (${worktree.branchName})`,
          });
        } else {
          pushLog({
            timestamp: Date.now(),
            kind: 'info',
            label: 'Workspace is not a Git repository; running sub-agent in read-only mode.',
          });
        }
      }

      const summary = await runner({
        id,
        cwd: effectiveCwd,
        mode: worktree ? 'worktree' : 'read-only',
        goal: request.goal,
        signal: controller.signal,
        waitUntilRunning: async () => {
          while (managed.gate) await managed.gate.wait;
          controller.signal.throwIfAborted();
        },
        onLog: pushLog,
        onToolCall: () => {
          info.toolCallCount += 1;
          this.emit();
        },
      });

      if (worktree) {
        const diff = await this.worktrees.inspectChanges(worktree);
        info.changedFiles = diff.changedFiles;
        if (diff.changedFiles.length === 0) {
          await this.worktrees.removeWorktree(worktree);
          managed.worktree = undefined;
          info.worktreeStatus = 'none';
        }
      }

      release();
      info.status = controller.signal.aborted ? 'aborted' : 'completed';
      info.summary = summary.trim() || '(Sub-agent completed with no text output)';
      info.endedAt = Date.now();
      this.emit();
      return this.get(id)!;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      release();
      info.status = controller.signal.aborted ? 'aborted' : 'failed';
      info.error = msg;
      info.endedAt = Date.now();
      pushLog({ timestamp: Date.now(), kind: 'error', label: msg });
      if (worktree) {
        const diff = await this.worktrees.inspectChanges(worktree);
        info.changedFiles = diff.changedFiles;
        if (diff.changedFiles.length === 0) {
          await this.worktrees.removeWorktree(worktree);
          managed.worktree = undefined;
          info.worktreeStatus = 'none';
        }
      }
      this.emit();
      return this.get(id)!;
    } finally {
      controller.signal.removeEventListener('abort', release);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  }

  /** Cooperative pause: finish in-flight work before starting the next tool or model call. */
  setPaused(id: string, paused: boolean): boolean {
    const entry = this.agents.get(id);
    if (!entry || entry.info.status !== 'running' || entry.controller.signal.aborted) return false;
    if (Boolean(entry.gate) === paused) return true;
    if (paused) {
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      entry.gate = { wait, release };
    } else {
      entry.gate?.release();
      entry.gate = undefined;
    }
    entry.info.paused = paused;
    this.emit();
    return true;
  }

  cancel(id: string): boolean {
    const entry = this.agents.get(id);
    if (!entry || entry.info.status !== 'running') return false;
    entry.controller.abort();
    return true;
  }

  async mergeWorktree(id: string): Promise<{ merged: boolean; files: string[]; message: string }> {
    const entry = this.agents.get(id);
    if (!entry?.worktree) {
      return { merged: false, files: [], message: 'No active worktree for this sub-agent.' };
    }
    const res = await this.worktrees.mergeIntoWorkspace(entry.worktree);
    entry.worktree = undefined;
    entry.info.worktreeStatus = res.merged ? 'merged' : 'discarded';
    entry.info.logs.push({
      timestamp: Date.now(),
      kind: 'info',
      label: res.message,
    });
    this.emit();
    return res;
  }

  async discardWorktree(id: string): Promise<boolean> {
    const entry = this.agents.get(id);
    if (!entry?.worktree) return false;
    await this.worktrees.removeWorktree(entry.worktree);
    entry.worktree = undefined;
    entry.info.worktreeStatus = 'discarded';
    entry.info.logs.push({
      timestamp: Date.now(),
      kind: 'info',
      label: 'Worktree discarded.',
    });
    this.emit();
    return true;
  }

  clearFinished(): SubAgentInfo[] {
    for (const [id, entry] of this.agents.entries()) {
      if (entry.info.status !== 'running' && entry.info.worktreeStatus !== 'active') {
        this.agents.delete(id);
      }
    }
    this.emit();
    return this.list();
  }

  async dispose(): Promise<void> {
    for (const entry of this.agents.values()) {
      if (entry.info.status === 'running') {
        entry.controller.abort();
      }
    }
    await this.worktrees.dispose();
  }
}

/**
 * Helper to execute a real Pi SDK `Agent` inside an isolated sub-agent context window.
 * Keeps all intermediate tool reads strictly isolated and returns only the final concise summary.
 */
export async function executePiSubAgent(opts: {
  AgentCtor: typeof Agent;
  model: Model<Api>;
  getApiKey: () => Promise<string>;
  tools: AgentTool<TSchema>[];
  streamFn: NonNullable<ConstructorParameters<typeof Agent>[0]>['streamFn'];
  ctx: SubAgentExecutionContext;
  maxSteps?: number;
}): Promise<string> {
  const { AgentCtor, model, getApiKey, tools, streamFn, ctx } = opts;
  const maxSteps = Math.max(4, Math.min(40, opts.maxSteps ?? 20));
  let steps = 0;

  const modeNotice =
    ctx.mode === 'worktree'
      ? `You are working inside an ISOLATED Git worktree at ${ctx.cwd}. You may edit/create files safely here without affecting the main workspace.`
      : `You are running in READ-ONLY research mode at ${ctx.cwd}. Do not modify files; inspect code and return a concise, high-signal report with exact file paths and line numbers.`;

  const agent = new AgentCtor({
    toolExecution: 'parallel',
    initialState: {
      systemPrompt: [
        'You are a focused VeloCode Sub-Agent working in an isolated context window.',
        modeNotice,
        'Return a concise, structured summary of your findings or changes so the parent agent can act without re-reading raw files.',
      ].join('\n'),
      model,
      thinkingLevel: 'off',
      tools,
      messages: [],
    },
    getApiKey,
    streamFn,
    transformContext: async messages => {
      await ctx.waitUntilRunning();
      return messages;
    },
    beforeToolCall: async ({ toolCall }) => {
      await ctx.waitUntilRunning();
      if (ctx.signal.aborted) {
        return { block: true, reason: 'Sub-agent cancelled by user.' };
      }
      steps += 1;
      if (steps > maxSteps) {
        return { block: true, reason: `Sub-agent step budget (${maxSteps}) reached; summarize your results now.` };
      }
      ctx.onToolCall();
      ctx.onLog({
        timestamp: Date.now(),
        kind: 'tool',
        label: toolCall.name,
      });
      return undefined;
    },
  });

  const onAbort = () => {
    try {
      agent.abort();
    } catch {
      // ignore
    }
  };
  ctx.signal.addEventListener('abort', onAbort, { once: true });

  let finalText = '';
  const unsub = agent.subscribe((event: AgentEvent) => {
    if (event.type === 'message_end' && event.message && typeof event.message === 'object') {
      const m = event.message as { role?: string; content?: unknown };
      if (m.role === 'assistant' && Array.isArray(m.content)) {
        const texts = m.content
          .filter((b): b is { type: 'text'; text: string } => Boolean(b && (b as { type?: string }).type === 'text'))
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (texts) {
          finalText = texts;
        }
      }
    }
  });

  try {
    await agent.prompt(ctx.goal);
    return finalText;
  } finally {
    unsub();
    ctx.signal.removeEventListener('abort', onAbort);
  }
}
