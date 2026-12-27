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
import { AgentRunner, STEERING_PROMPT_PREFIX } from '../extension/agent/AgentRunner.js';
import { MessageQueue } from '../extension/agent/MessageQueue.js';
import { PolicyEngine } from '../extension/agent/PolicyEngine.js';

function makeStream(msg: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'start', partial: msg });
  if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
    stream.push({ type: 'error', reason: msg.stopReason, error: msg });
  } else {
    stream.push({ type: 'done', reason: msg.stopReason, message: msg });
  }
  stream.end(msg);
  return stream;
}

function assistant(
  model: Model<Api>,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'],
  errorMessage?: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

function lastUserText(ctx: Context): string {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i];
    if (m.role === 'user') {
      if (typeof m.content === 'string') return m.content;
      const block = m.content.find((b) => b.type === 'text') as { text: string } | undefined;
      return block?.text ?? '';
    }
  }
  return '';
}

async function waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitUntil timed out');
}

function createHarness(
  cwd: string,
  streamFn: (model: Model<Api>, ctx: Context) => ReturnType<typeof makeStream> | Promise<ReturnType<typeof makeStream>>,
  approvalMode: 'silent-safe' | 'default' = 'silent-safe',
) {
  const events: ExtensionEventMessage[] = [];
  const session: SessionDetail = {
    id: 'sess_q',
    title: 'Queue Session',
    workspaceKey: 'test',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messageCount: 0,
    messages: [],
    agentMessages: [],
  };
  const profile: ModelProfile = {
    id: 'p1',
    name: 'P',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    modelId: 'claude-sonnet-4-5',
  };
  const runner = new AgentRunner(
    { resolveActiveProfile: async () => ({ profile, apiKey: 'k' }) } as never,
    new PolicyEngine({ approvalMode }),
    {
      captureBeforeEdit: async () => {},
      recordAfterEdit: async () => null,
      revertTurn: async () => ({ revertedCount: 0, errors: [] }),
    } as never,
    {
      getActiveSession: () => session,
      listSessions: async () => [session],
      appendMessage: async (msg: ChatMessage) => {
        session.messages.push(msg);
        return session;
      },
      updateMessage: async (id: string, updater: (msg: ChatMessage) => void) => {
        const target = session.messages.find((m) => m.id === id);
        if (target) updater(target);
      },
      saveAgentMessages: async (msgs: unknown[]) => {
        session.agentMessages = msgs;
      },
      saveActivePlan: async () => {},
    } as never,
    {
      getWorkspaceRoots: () => [cwd],
      buildPromptWithContext: (text: string) => ({ prompt: text, labels: [] }),
      toRelativePath: (abs: string) => path.relative(cwd, abs),
    } as never,
    { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
    (evt) => events.push(evt),
    {
      budgetOverride: () => ({ mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 }),
      thinkingPrefsOverride: () => ({ reasoningEffort: 'off', displayMode: 'auto-collapse' }),
      streamFnOverride: (m, ctx) => streamFn(m, ctx) as never,
    },
  );
  return { runner, events, session };
}

const doneCount = (events: ExtensionEventMessage[]) =>
  events.filter((e) => e.kind === 'event:assistantDone').length;

describe('MessageQueue state machine', () => {
  it('enqueues, edits, removes, reorders, and pauses/resumes', () => {
    const states: unknown[] = [];
    const q = new MessageQueue((s) => states.push(s));
    const a = q.enqueue('a', undefined, '', []);
    const b = q.enqueue('b', undefined, '', []);
    const c = q.enqueue('c', undefined, '', ['src/x.ts']);
    expect(q.getState().items.map((i) => i.text)).toEqual(['a', 'b', 'c']);
    expect(q.getState().items[2].contextLabels).toEqual(['src/x.ts']);
    // contextPrefix must never leak to the public state
    expect(Object.keys(q.getState().items[0])).not.toContain('contextPrefix');

    expect(q.update(b.id, '  b2 ')).toBe(true);
    expect(q.update(b.id, '   ')).toBe(false);
    q.reorder([c.id, a.id]);
    expect(q.getState().items.map((i) => i.text)).toEqual(['c', 'a', 'b2']);

    expect(q.remove(a.id)?.text).toBe('a');
    expect(q.remove('missing')).toBeUndefined();

    q.pause('approval');
    expect(q.isPaused()).toBe(true);
    q.releaseApprovalPause();
    expect(q.isPaused()).toBe(false);

    q.pause('error', 'boom');
    q.releaseApprovalPause();
    expect(q.getState().pauseReason).toBe('error');
    expect(q.getState().pauseDetail).toBe('boom');
    q.resume();
    expect(q.isPaused()).toBe(false);

    expect(q.shift()?.text).toBe('c');
    expect(states.length).toBeGreaterThan(5);
  });
});

describe('REQ-03 Queue & Steering end-to-end', () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function makeWorkspace(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req03-'));
    tempDirs.push(dir);
    await fs.writeFile(path.join(dir, 'a.txt'), 'hello\nworld\n', 'utf8');
    return dir;
  }

  it('AC1: 3 messages queued while running can be reordered/removed and auto-run in order after the turn', async () => {
    const cwd = await makeWorkspace();
    const prompts: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;

    const { runner, events, session } = createHarness(cwd, async (model, ctx) => {
      const userText = lastUserText(ctx);
      if (first) {
        first = false;
        prompts.push(userText);
        await gate; // keep the first turn running until the queue has been arranged
      } else {
        prompts.push(userText);
      }
      return makeStream(assistant(model, [{ type: 'text', text: `ok: ${userText}` }], 'stop'));
    });

    await runner.submitMessage('initial task');
    expect(runner.isRunning()).toBe(true);

    const r1 = await runner.submitMessage('follow-up 1');
    const r2 = await runner.submitMessage('follow-up 2');
    const r3 = await runner.submitMessage('follow-up 3');
    expect(r1.queued && r2.queued && r3.queued).toBe(true);
    expect(runner.getQueueState().items).toHaveLength(3);
    expect(events.some((e) => e.kind === 'event:queueUpdated')).toBe(true);

    // Reorder: 3, 1, 2 ; then remove 1 ; edit 2
    runner.reorderQueue([r3.queueItemId!, r1.queueItemId!, r2.queueItemId!]);
    const removed = runner.removeQueuedMessage(r1.queueItemId!);
    expect(removed.removed?.text).toBe('follow-up 1');
    runner.updateQueuedMessage(r2.queueItemId!, 'follow-up 2 (edited)');
    expect(runner.getQueueState().items.map((i) => i.text)).toEqual([
      'follow-up 3',
      'follow-up 2 (edited)',
    ]);

    release();
    await waitUntil(() => doneCount(events) === 3 && !runner.isRunning());

    expect(prompts).toEqual(['initial task', 'follow-up 3', 'follow-up 2 (edited)']);
    expect(runner.getQueueState().items).toHaveLength(0);
    const userMsgs = session.messages.filter((m) => m.role === 'user').map((m) => m.content);
    expect(userMsgs).toEqual(['initial task', 'follow-up 3', 'follow-up 2 (edited)']);
  });

  it.each([false, true])('AC2: steering is injected once at the next tool boundary and keeps context (from queue: %s)', async (fromQueue) => {
    const cwd = await makeWorkspace();
    const contexts: Context[] = [];
    let call = 0;
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((r) => (releaseTool = r));

    const { runner, events, session } = createHarness(cwd, async (model, ctx) => {
      call += 1;
      contexts.push({ ...ctx, messages: [...ctx.messages] });
      if (call === 1) {
        return makeStream(
          assistant(
            model,
            [
              { type: 'text', text: 'Reading a.txt first.' },
              { type: 'toolCall', id: 'c1', name: 'Read', arguments: { file_path: 'a.txt' } },
            ],
            'toolUse',
          ),
        );
      }
      if (call === 2) {
        await toolGate;
      }
      const steered = lastUserText(ctx).startsWith(STEERING_PROMPT_PREFIX);
      return makeStream(
        assistant(model, [{ type: 'text', text: steered ? 'Switching to TypeScript as requested.' : 'done' }], 'stop'),
      );
    });

    await runner.submitMessage('summarize a.txt');
    // Wait until the first tool has been executed so steering lands between tool calls
    await waitUntil(() =>
      events.some((e) => e.kind === 'event:toolUpdate' && e.payload.toolCall.status === 'completed'),
    );
    const guidance = 'Use TypeScript for any examples';
    if (fromQueue) {
      const { queueItemId } = await runner.submitMessage('draft');
      runner.updateQueuedMessage(queueItemId!, guidance);
      runner.steerQueuedMessage(queueItemId!);
      runner.steerQueuedMessage(queueItemId!);
      expect(runner.getQueueState().items).toHaveLength(0);
      expect(runner.getQueueState().pendingSteers[0]).not.toHaveProperty('source');
    } else {
      expect((await runner.steer(guidance)).mode).toBe('steered');
    }
    expect(runner.getQueueState().pendingSteers).toHaveLength(1);
    releaseTool();

    await waitUntil(() => doneCount(events) === 1 && !runner.isRunning());

    const injected = events.find((e) => e.kind === 'event:steerInjected');
    expect(injected).toBeDefined();
    if (injected?.kind === 'event:steerInjected') {
      expect(injected.payload.segment.text).toBe('Use TypeScript for any examples');
    }
    expect(runner.getQueueState().pendingSteers).toHaveLength(0);

    // The LLM call right after injection sees full prior context (user prompt + tool result) plus the steer
    const steeredCtx = contexts.find((c) => lastUserText(c).startsWith(STEERING_PROMPT_PREFIX));
    expect(steeredCtx).toBeDefined();
    const roles = steeredCtx!.messages.map((m) => m.role);
    expect(roles[0]).toBe('user');
    expect(roles).toContain('toolResult');
    expect(roles[roles.length - 1]).toBe('user');

    const assistantMsg = session.messages.find((m) => m.role === 'assistant');
    const steerSeg = assistantMsg?.segments?.find((s) => s.type === 'steer');
    expect(steerSeg).toBeDefined();
    expect(assistantMsg?.content).toContain('Switching to TypeScript as requested.');
    // Only one assistant turn: steering did not interrupt or restart execution
    expect(session.messages.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('pauses the queue when the previous turn fails and resumes on demand', async () => {
    const cwd = await makeWorkspace();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let call = 0;
    const { runner, events } = createHarness(cwd, async (model, ctx) => {
      call += 1;
      if (call === 1) {
        await gate;
        return makeStream(assistant(model, [], 'error', 'upstream 500'));
      }
      return makeStream(assistant(model, [{ type: 'text', text: `ok ${lastUserText(ctx)}` }], 'stop'));
    });

    await runner.submitMessage('will fail');
    await runner.submitMessage('queued after failure');
    release();
    await waitUntil(() => doneCount(events) === 1 && !runner.isRunning());
    await new Promise((r) => setTimeout(r, 30));

    const state = runner.getQueueState();
    expect(state.paused).toBe(true);
    expect(state.pauseReason).toBe('error');
    expect(state.items).toHaveLength(1);
    expect(doneCount(events)).toBe(1);

    await runner.resumeQueue();
    await waitUntil(() => doneCount(events) === 2 && !runner.isRunning());
    expect(runner.getQueueState().items).toHaveLength(0);
    expect(runner.getQueueState().paused).toBe(false);
  });

  it('holds the queue during an approval checkpoint and pauses it when the user aborts', async () => {
    const cwd = await makeWorkspace();
    let call = 0;
    const { runner, events } = createHarness(
      cwd,
      (model) => {
        call += 1;
        if (call === 1) {
          return makeStream(
            assistant(
              model,
              [
                { type: 'text', text: 'Editing a.txt.' },
                {
                  type: 'toolCall',
                  id: 'w1',
                  name: 'Write',
                  arguments: { file_path: 'a.txt', content: 'changed' },
                },
              ],
              'toolUse',
            ),
          );
        }
        return makeStream(assistant(model, [{ type: 'text', text: 'done' }], 'stop'));
      },
      'default',
    );

    await runner.submitMessage('edit a.txt');
    await waitUntil(() => events.some((e) => e.kind === 'event:approvalRequest'));
    await runner.submitMessage('next task');
    // Approval requested before the item was queued -> queue is not auto-paused, but must not run yet
    expect(runner.getQueueState().items).toHaveLength(1);

    await runner.abort();
    await waitUntil(() => doneCount(events) === 1 && !runner.isRunning());
    await new Promise((r) => setTimeout(r, 30));
    const state = runner.getQueueState();
    expect(state.paused).toBe(true);
    expect(state.pauseReason).toBe('aborted');
    expect(state.items[0].text).toBe('next task');
  });

  it.each([false, true])('recovers uninjected steering messages (from queue: %s)', async (fromQueue) => {
    const cwd = await makeWorkspace();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let call = 0;
    let entered = false;
    const { runner, events } = createHarness(cwd, async (model) => {
      call += 1;
      if (call === 1) {
        entered = true;
        await gate;
        return makeStream(assistant(model, [], 'error', 'network down'));
      }
      return makeStream(assistant(model, [{ type: 'text', text: 'ok' }], 'stop'));
    });

    await runner.submitMessage('first');
    // Steer while the (soon failing) LLM request is in flight, so it never reaches a tool boundary
    await waitUntil(() => entered);
    const text = 'please also add tests';
    const original = fromQueue ? await runner.submitMessage(text) : undefined;
    if (original) runner.steerQueuedMessage(original.queueItemId!);
    else await runner.steer(text);
    release();
    await waitUntil(() => doneCount(events) === 1 && !runner.isRunning());
    await new Promise((r) => setTimeout(r, 30));

    const state = runner.getQueueState();
    expect(state.pendingSteers).toHaveLength(0);
    expect(state.items.map((i) => i.text)).toEqual([text]);
    if (original) expect(state.items[0].id).toBe(original.queueItemId);
    expect(state.paused).toBe(true);
  });
});
