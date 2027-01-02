import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type Model, type Api } from '@mariozechner/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, defaultValue: unknown) => defaultValue,
    }),
  },
}));

import type { ExtensionEventMessage } from '../shared/protocol.js';
import type { ChatMessage, ExecutionBudgetConfig, ModelProfile, SessionDetail } from '../shared/types.js';
import { AgentRunner } from '../extension/agent/AgentRunner.js';
import { recentReviewContext, reviewAction, REVIEW_PROMPT } from '../extension/agent/AutoApproval.js';
import { PolicyEngine } from '../extension/agent/PolicyEngine.js';

function makeStreamResult(msg: AssistantMessage) {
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

function makeAssistantMessage(
  model: Model<Api>,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'],
  usage = { input: 500, output: 120, cacheRead: 0, cacheWrite: 0 },
  errorMessage?: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      ...usage,
      totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

async function waitForDone(events: ExtensionEventMessage[], timeoutMs = 15_000): Promise<ExtensionEventMessage> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const done = events.find((e) => e.kind === 'event:assistantDone');
    if (done) return done;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for event:assistantDone');
}

function createHarness(
  cwd: string,
  budget: ExecutionBudgetConfig,
  streamFnOverride: (model: Model<Api>, context: Context) => ReturnType<typeof makeStreamResult>,
  completeFnOverride?: (model: Model<Api>, context: Context) => Promise<AssistantMessage>,
  profileOverrides?: Partial<ModelProfile>,
  approvalMode: 'silent-safe' | 'auto' = 'silent-safe',
) {
  const events: ExtensionEventMessage[] = [];
  const session: SessionDetail = {
    id: 'sess_test',
    title: 'Test Session',
    workspaceKey: 'test',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messageCount: 0,
    messages: [],
    agentMessages: [],
  };

  const profile: ModelProfile = {
    id: 'prof_1',
    name: 'Test Profile',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    modelId: 'claude-sonnet-4-5',
    ...profileOverrides,
  };

  const profileManager = {
    getActiveProfile: () => profile,
    resolveActiveProfile: async () => ({ profile, apiKey: 'test-key' }),
    resolveProfileById: async (id: string) => id === profile.id ? { profile, apiKey: 'test-key' } : null,
  };

  const sessionManager = {
    getActiveSession: () => session,
    persistSession: vi.fn(async (_session: SessionDetail) => {}),
    listSessions: async () => [session],
    appendMessage: async (msg: ChatMessage) => {
      session.messages.push(msg);
      session.messageCount = session.messages.length;
      return session;
    },
    updateMessage: async (id: string, updater: (msg: ChatMessage) => void) => {
      const target = session.messages.find((m) => m.id === id);
      if (target) updater(target);
    },
    saveAgentMessages: async (msgs: unknown[]) => {
      session.agentMessages = msgs;
    },
  };

  const ideContextService = {
    getWorkspaceRoots: () => [cwd],
    buildPromptWithContext: (text: string) => ({ prompt: text, labels: [] }),
    toRelativePath: (abs: string) => path.relative(cwd, abs),
  };

  const snapshotManager = {
    captureBeforeEdit: async () => {},
    recordAfterEdit: async () => null,
    revertTurn: async () => ({ revertedCount: 0, errors: [] }),
  };

  const logger = {
    info: vi.fn<(message: string) => void>(),
    warn: () => {},
    error: () => {},
    debug: () => {},
  };

  const policy = new PolicyEngine({ approvalMode });
  const runner = new AgentRunner(
    profileManager as never,
    policy,
    snapshotManager as never,
    sessionManager as never,
    ideContextService as never,
    logger as never,
    (evt) => events.push(evt),
    {
      budgetOverride: () => budget,
      streamFnOverride: (m, ctx) => streamFnOverride(m, ctx),
      completeFnOverride: completeFnOverride
        ? (m, ctx) => completeFnOverride(m, ctx)
        : undefined,
    },
  );

  return { runner, events, session, policy, logger, persistSession: sessionManager.persistSession };
}

describe('REQ-01 AgentRunner end-to-end execution guarantees', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeWorkspace(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req01-'));
    tempDirs.push(dir);
    await fs.writeFile(
      path.join(dir, 'sample.txt'),
      Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join('\n'),
      'utf8',
    );
    return dir;
  }

  it.each([
    [undefined, 272000], ['maximum', 872000],
  ] as const)('uses the selected %s window for idle usage, live requests and completed sessions', async (mode, expected) => {
    const modelId = 'gpt-6.3-astra';
    const windows: number[] = [];
    const { runner, events } = createHarness(await makeWorkspace(),
      { mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 },
      model => {
        windows.push(model.contextWindow);
        return makeStreamResult(makeAssistantMessage(model, [{ type: 'text', text: 'OK' }], 'stop'));
      }, undefined, { protocol: 'oauth-chatgpt', baseUrl: 'https://api.openai.com/v1', modelId,
        availableModels: [{ id: modelId, contextWindow: 272000, maxContextWindow: 872000, contextWindowMode: mode }] });
    expect((await runner.getContextUsage(modelId)).window).toBe(expected);
    await runner.sendMessage('test window');
    await waitForDone(events);
    expect(windows).toEqual([expected]);
    expect((await runner.getContextUsage(modelId)).window).toBe(expected);
  });

  it('clarifies that committing authorizes staging without authorizing unrelated actions', () => {
    expect(REVIEW_PROMPT).toContain('ordinary local staging (git add)');
    expect(REVIEW_PROMPT).toContain('do not require a separate confirmation merely because staging changes the Git index');
    expect(REVIEW_PROMPT).toContain('does not authorize pushing');
    expect(REVIEW_PROMPT).toContain('including chained commands and paths');
  });

  it('includes the last four non-empty user messages without truncating long text', () => {
    const base = { id: 'old', createdAt: 1, role: 'user' as const, content: 'old' };
    const recent = recentReviewContext([
      base, { ...base, content: 'first' }, { ...base, role: 'system' },
      { ...base, content: 'second' }, { ...base, role: 'assistant', content: 'proposal', thinking: 'private' },
      { ...base, content: 'third' }, { ...base, content: '  ' },
      { ...base, content: 'a'.repeat(2000), attachedImages: [] },
      { ...base, role: 'assistant', content: 'latest response' },
    ]);
    expect(recent).toEqual([
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second' },
      { role: 'user', content: 'third' },
      { role: 'user', content: 'a'.repeat(2000) },
    ]);
  });

  it('asks on timeout even when the provider ignores abort, but denies user cancellation', async () => {
    const stalled = () => new Promise<string>(() => {});
    expect(await reviewAction(stalled, undefined, 10)).toEqual({ decision: 'ask', reason: 'AI review timed out' });
    const controller = new AbortController();
    const pending = reviewAction(stalled, controller.signal);
    controller.abort();
    expect(await pending).toMatchObject({ decision: 'deny' });
  });

  it.each([
    ['ALLOW', 'stop', true, ''],
    ['DENY', 'stop', false, ''],
    ['{"decision":"ALLOW","reason":"within scope"}', 'stop', true, ''],
    ['{"decision":"DENY","reason":"outside scope"}', 'stop', false, ''],
    ['{"decision":"ASK","reason":"unclear target"}', 'stop', true, 'unclear target'],
    ['ALLOW maybe', 'stop', false, 'Invalid AI review response'],
    ['{"decision":"ALLOW"}', 'stop', false, 'Invalid AI review response'],
    ['ALLOW', 'length', false, 'AI review request failed (output truncated)'],
    ['ALLOW', 'error', true, 'AI review request failed (HTTP 400)'],
  ] as const)('auto approval: %s (%s)', async (text, stopReason, allowed, promptReason) => {
    const cwd = await makeWorkspace();
    const file = path.join(cwd, 'approved.txt');
    const review = vi.fn(async (model: Model<Api>, _context: Context) =>
      makeAssistantMessage(model, [{ type: 'text', text }], stopReason, undefined,
        stopReason === 'error' ? `400 Unsupported parameter: hello ${file}` : undefined));
    let first = true;
    const { runner, events, session, logger } = createHarness(
      cwd,
      { mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 },
      model => {
        if (!first) return makeStreamResult(makeAssistantMessage(model, [{ type: 'text', text: 'Done' }], 'stop'));
        first = false;
        return makeStreamResult(makeAssistantMessage(model, [{
          type: 'toolCall', id: 'write_1', name: 'Write', arguments: { file_path: file, content: 'hello' },
        }], 'toolUse'));
      },
      review, undefined, 'auto',
    );
    session.messages.push(
      { id: 'u', role: 'user', content: 'Where should the greeting go?', createdAt: 1 },
      { id: 'a', role: 'assistant', content: 'Write hello to approved.txt', createdAt: 2 },
    );
    await runner.sendMessage('ok 继续');
    const request = () => events.find(e => e.kind === 'event:approvalRequest');
    if (promptReason) {
      const approval = await vi.waitFor(() => {
        const event = request();
        if (event?.kind !== 'event:approvalRequest') throw new Error('Waiting for manual review');
        return event.payload.approval;
      });
      expect(approval.reason).toContain(promptReason);
      expect(approval.reason).not.toContain('Unsupported parameter');
      await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(runner.respondApproval(approval.requestId, allowed ? 'allow' : 'deny').accepted).toBe(true);
    }
    await waitForDone(events);
    if (!promptReason) expect(request()).toBeUndefined();
    if (text.includes('outside scope')) expect(JSON.stringify(events)).toContain('AI denied: outside scope');
    expect(review).toHaveBeenCalledTimes(1);
    const audit = logger.info.mock.calls.map(([line]) => line).filter(line => line.startsWith('[approval]')).join('\n');
    expect(audit).toContain('id=write_1 tool=Write mode=auto policy=ask risk=medium rule=default-file-edit');
    expect(audit).toContain(`ai=${promptReason ? 'ask' : allowed ? 'allow' : 'deny'}`);
    if (promptReason) {
      expect(audit).toContain(promptReason);
      expect(audit).toContain(`manual=${allowed ? 'allow' : 'deny'}`);
    } else {
      expect(audit).not.toContain('manual=');
    }
    expect(audit).not.toContain(file);
    expect(audit).not.toContain('hello');
    const context = review.mock.calls[0][1];
    expect(context.messages).toHaveLength(1);
    expect(context.messages[0].content).toEqual([{ type: 'text', text: expect.stringContaining('"userRequest":"ok 继续"') }]);
    expect(JSON.stringify(context.messages)).toContain('Where should the greeting go?');
    expect(JSON.stringify(context.messages)).not.toContain('Write hello to approved.txt');
    if (allowed) expect(await fs.readFile(file, 'utf8')).toBe('hello');
    else await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['before', 'during', 'manual'])('honors Plan mode switched %s approval', async stage => {
    const cwd = await makeWorkspace();
    const file = path.join(cwd, 'blocked.txt');
    let first = true;
    const review = vi.fn(async (model: Model<Api>): Promise<AssistantMessage> => {
      if (stage === 'during') policy.updateConfig({ approvalMode: 'plan' });
      const text = stage === 'manual' ? '{"decision":"ASK","reason":"confirm"}' : 'ALLOW';
      return makeAssistantMessage(model, [{ type: 'text', text }], 'stop');
    });
    const { runner, events, policy } = createHarness(
      cwd,
      { mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 },
      model => {
        if (!first) return makeStreamResult(makeAssistantMessage(model, [{ type: 'text', text: 'Done' }], 'stop'));
        first = false;
        return makeStreamResult(makeAssistantMessage(model, [{
          type: 'toolCall', id: 'blocked', name: 'Write', arguments: { file_path: file, content: 'test' },
        }], 'toolUse'));
      }, review, undefined, 'auto',
    );
    if (stage === 'before') policy.updateConfig({ approvalMode: 'plan' });
    await runner.sendMessage('Write blocked.txt');
    if (stage === 'manual') {
      const id = await vi.waitFor(() => {
        const event = events.find(e => e.kind === 'event:approvalRequest');
        if (event?.kind !== 'event:approvalRequest') throw new Error('Waiting for manual review');
        return event.payload.approval.requestId;
      });
      policy.updateConfig({ approvalMode: 'plan' });
      runner.respondApproval(id, 'allow');
    }
    await waitForDone(events);
    expect(review).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
    await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([false, true])('generates a first-turn topic with the fast model (manual rename: %s)', async (rename) => {
    const complete = vi.fn(async (model: Model<Api>) => {
      if (rename) session.title = '手动标题';
      return makeAssistantMessage(model, [{ type: 'text', text: '“工具栏布局”' }], 'stop');
    });
    const { runner, events, session, persistSession } = createHarness(
      await makeWorkspace(),
      { mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 },
      model => makeStreamResult(makeAssistantMessage(model, [{ type: 'text', text: 'OK' }], 'stop')),
      complete,
      { smallFastModelId: 'claude-haiku-4-5' },
    );
    session.title = 'New Chat';
    await runner.sendMessage('帮我调整工具栏布局');
    await waitForDone(events);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0][0].id).toBe('claude-haiku-4-5');
    expect(session.title).toBe(rename ? '手动标题' : '工具栏布局');
    expect(persistSession).toHaveBeenCalledTimes(rename ? 0 : 1);
  });

  it('AC1: executes more than 50 consecutive tool calls (55 steps) in default Unlimited mode without truncation', async () => {
    const cwd = await makeWorkspace();
    let step = 0;
    const TARGET_STEPS = 55;

    const { runner, events, session } = createHarness(
      cwd,
      { mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 },
      (model) => {
        step += 1;
        if (step <= TARGET_STEPS) {
          return makeStreamResult(
            makeAssistantMessage(
              model,
              [
                {
                  type: 'toolCall',
                  id: `call_${step}`,
                  name: 'Read',
                  arguments: { file_path: 'sample.txt', offset: step, limit: 1 },
                },
              ],
              'toolUse',
            ),
          );
        }
        return makeStreamResult(
          makeAssistantMessage(model, [{ type: 'text', text: `Completed all ${TARGET_STEPS} steps.` }], 'stop'),
        );
      },
    );

    await runner.sendMessage('Read 55 distinct lines sequentially');
    const doneEvt = await waitForDone(events);
    expect(doneEvt.kind).toBe('event:assistantDone');
    if (doneEvt.kind === 'event:assistantDone') {
      expect(doneEvt.payload.error).toBeUndefined();
      expect(doneEvt.payload.pauseNotice).toBeUndefined();
      expect(doneEvt.payload.usage?.toolCallCount).toBe(TARGET_STEPS);
    }

    const assistantMsg = session.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.toolCalls).toHaveLength(TARGET_STEPS);
    expect(assistantMsg?.content).toContain(`Completed all ${TARGET_STEPS} steps.`);
  });

  it('AC2: triggers circuit breaker within 5 calls on repeated identical errors and pauses with clear reason', async () => {
    const cwd = await makeWorkspace();
    let llmCalls = 0;

    const { runner, events, session } = createHarness(
      cwd,
      { mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 },
      (model) => {
        llmCalls += 1;
        // Repeatedly try an Edit with non-existent old_string (slightly varying old_string to test error-signature breaker)
        return makeStreamResult(
          makeAssistantMessage(
            model,
            [
              {
                type: 'toolCall',
                id: `err_call_${llmCalls}`,
                name: 'Edit',
                arguments: {
                  file_path: 'sample.txt',
                  old_string: `MISSING_PATTERN_${llmCalls}`,
                  new_string: 'patched',
                },
              },
            ],
            'toolUse',
          ),
        );
      },
    );

    await runner.sendMessage('Try editing sample.txt');
    const doneEvt = await waitForDone(events);

    expect(llmCalls).toBeLessThanOrEqual(5);
    expect(llmCalls).toBe(4);
    if (doneEvt.kind === 'event:assistantDone') {
      expect(doneEvt.payload.error).toBeUndefined();
      expect(doneEvt.payload.pauseNotice?.kind).toBe('loop-breaker');
      expect(doneEvt.payload.pauseNotice?.toolName).toBe('Edit');
      expect(doneEvt.payload.pauseNotice?.repeatCount).toBe(4);
      expect(doneEvt.payload.pauseNotice?.reason).toContain('Edit');
    }

    const assistantMsg = session.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.pauseNotice?.kind).toBe('loop-breaker');
  });

  it('enforces custom step budget when user configures Custom mode', async () => {
    const cwd = await makeWorkspace();
    let step = 0;

    const { runner, events } = createHarness(
      cwd,
      { mode: 'custom', maxTurns: 3, maxTokenBudget: 0, loopBreakerThreshold: 4 },
      (model) => {
        step += 1;
        return makeStreamResult(
          makeAssistantMessage(
            model,
            [
              {
                type: 'toolCall',
                id: `budget_call_${step}`,
                name: 'Read',
                arguments: { file_path: 'sample.txt', offset: step, limit: 1 },
              },
            ],
            'toolUse',
          ),
        );
      },
    );

    await runner.sendMessage('Keep reading');
    const doneEvt = await waitForDone(events);

    expect(step).toBe(3);
    if (doneEvt.kind === 'event:assistantDone') {
      expect(doneEvt.payload.pauseNotice?.kind).toBe('budget-turns');
      expect(doneEvt.payload.pauseNotice?.turnsUsed).toBe(3);
    }
  });

  it('AC3: auto-compacts via L2 semantic summary on context overflow / near-window and supports manual /compact', async () => {
    const cwd = await makeWorkspace();
    let callIdx = 0;
    const observedMessageCounts: number[] = [];

    const { runner, events, session } = createHarness(
      cwd,
      { mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 },
      (model, ctx) => {
        callIdx += 1;
        observedMessageCounts.push(ctx.messages.length);

        // Simulate a provider returning Context Overflow on call 2, then succeeding after automatic L2 compaction
        if (callIdx === 1) {
          return makeStreamResult(
            makeAssistantMessage(
              model,
              [
                {
                  type: 'toolCall',
                  id: 'read_big',
                  name: 'Read',
                  arguments: { file_path: 'sample.txt', offset: 1, limit: 100 },
                },
              ],
              'toolUse',
              { input: 15_000, output: 200, cacheRead: 0, cacheWrite: 0 },
            ),
          );
        }
        if (callIdx === 2) {
          return makeStreamResult(
            makeAssistantMessage(
              model,
              [{ type: 'text', text: '' }],
              'error',
              { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              'prompt is too long: maximum context length exceeded',
            ),
          );
        }
        return makeStreamResult(
          makeAssistantMessage(
            model,
            [{ type: 'text', text: 'Recovered seamlessly after L2 compaction!' }],
            'stop',
            { input: 2_000, output: 150, cacheRead: 0, cacheWrite: 0 },
          ),
        );
      },
      async (model) =>
        makeAssistantMessage(
          model,
          [
            {
              type: 'text',
              text: '### 1. User Goal\nRead sample.txt and summarize findings.\n### 2. Completed Changes\nRead lines 1-100 of sample.txt.',
            },
          ],
          'stop',
        ),
      { modelId: 'gpt-4' }, // 32k context window
    );

    await runner.sendMessage('Inspect sample.txt thoroughly');
    const doneEvt = await waitForDone(events);

    expect(callIdx).toBe(3); // Call 1 (Read) -> Call 2 (Overflow error) -> L2 Compact -> Call 3 (Success)
    expect(events.some((e) => e.kind === 'event:contextCompacted')).toBe(true);
    if (doneEvt.kind === 'event:assistantDone') {
      expect(doneEvt.payload.error).toBeUndefined();
    }

    const assistantMsg = session.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.content).toContain('Recovered seamlessly after L2 compaction!');
    expect(assistantMsg?.compactions?.length).toBeGreaterThanOrEqual(1);

    // Now test manual `/compact` on the persisted session history
    const manualRes = await runner.compactSession('preserve sample.txt findings');
    expect(manualRes.compacted).toBe(true);
    expect(manualRes.notice?.level).toBe('manual');
    expect(manualRes.notice?.summaryPreview).toContain('sample.txt');
    expect(manualRes.systemMessage?.role).toBe('system');
    expect(Array.isArray(session.agentMessages)).toBe(true);
    expect((session.agentMessages as unknown[]).length).toBeLessThanOrEqual(4);
  });
});
