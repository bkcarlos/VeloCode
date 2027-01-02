import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  completeSimple,
  createAssistantMessageEventStream,
  Type,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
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
import {
  summarizeThinkingActionHint,
  synthesizePreToolIntent,
} from '../shared/thinkingIntent.js';
import type {
  ChatMessage,
  ModelProfile,
  SessionDetail,
  TaskPlanState,
  ThinkingPreferences,
  ToolCallState,
} from '../shared/types.js';
import { buildPiModel, modelStreamOptions } from '../extension/agent/PiModel.js';
import { AgentRunner } from '../extension/agent/AgentRunner.js';
import { PolicyEngine } from '../extension/agent/PolicyEngine.js';
import { createCodingTools } from '../extension/agent/tools.js';

describe('REQ-02 ThinkingIntent helpers', () => {
  it('respects the reasoning switch regardless of model name', () => {
    const profile: ModelProfile = {
      id: 'chatgpt', name: 'ChatGPT', protocol: 'oauth-chatgpt',
      baseUrl: '', modelId: 'gpt-6.3-astra',
    };
    expect(buildPiModel(profile, true).reasoning).toBe(true);
    expect(buildPiModel(profile, false).reasoning).toBe(false);
  });

  it.each(['oauth-chatgpt', 'openai-responses'] as const)('omits implicit reasoning effort on %s reviews but preserves explicit effort', async protocol => {
    const profile: ModelProfile = {
      id: 'test', name: 'Test', protocol, baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-5-codex',
    };
    const model = buildPiModel(profile, true);
    const options = modelStreamOptions(profile);
    const payloads: unknown[] = [];
    for (const reasoning of [undefined, 'high'] as const) {
      await completeSimple(model, { messages: [{ role: 'user', content: 'review', timestamp: 1 }] }, {
        ...options, apiKey: 'test', reasoning,
        onPayload: async (body, target) => {
          payloads.push(await options.onPayload?.(body, target) ?? body);
          throw new Error('Captured before sending');
        },
      });
    }
    expect(payloads).toHaveLength(2);
    expect(JSON.parse(JSON.stringify(payloads[0]))).not.toHaveProperty('reasoning');
    expect(payloads[1]).toMatchObject({ reasoning: { effort: 'high' } });
  });

  it('produces localized single-line thinking summary hints and pre-tool intent fallback statements', () => {
    const editTools: ToolCallState[] = [
      {
        toolUseId: 't1',
        toolName: 'Edit',
        input: { file_path: 'src/a.ts' },
        status: 'completed',
        startedAt: 1,
        endedAt: 2,
      },
      {
        toolUseId: 't2',
        toolName: 'Edit',
        input: { file_path: 'src/b.ts' },
        status: 'completed',
        startedAt: 2,
        endedAt: 3,
      },
    ];

    expect(summarizeThinkingActionHint('Let me inspect and update.', editTools, 'zh-CN')).toBe(
      '拟修改 2 个文件',
    );
    expect(summarizeThinkingActionHint('Let me inspect and update.', editTools, 'en')).toBe(
      'Planning to edit 2 files',
    );

    // Pre-action intent synthesis guarantees no bare tool call lacks context
    const singleReadIntentZh = synthesizePreToolIntent(
      [
        {
          toolUseId: 'r1',
          toolName: 'Read',
          input: { file_path: 'src/auth.ts' },
          status: 'running',
          startedAt: 1,
        },
      ],
      undefined,
      'zh-CN',
    );
    expect(singleReadIntentZh).toContain('auth.ts');

    const mixedIntentEn = synthesizePreToolIntent(
      [
        {
          toolUseId: 'r1',
          toolName: 'Read',
          input: { file_path: 'src/auth.ts' },
          status: 'completed',
          startedAt: 1,
        },
        {
          toolUseId: 'b1',
          toolName: 'Bash',
          input: { command: 'pnpm test' },
          status: 'running',
          startedAt: 2,
        },
      ],
      undefined,
      'en',
    );
    expect(mixedIntentEn).toContain('2 planned steps');
    expect(mixedIntentEn).toContain('1 read');
    expect(mixedIntentEn).toContain('1 command');
  });

  it('TodoWrite and UpdatePlan tools publish normalized TaskPlanState and pass default policy silently', async () => {
    const published: TaskPlanState[] = [];
    const tools = createCodingTools(process.cwd(), Type, {
      onPlanUpdate: (plan) => published.push(plan),
    });
    const byName = new Map(tools.map((t) => [t.name, t]));

    expect(byName.has('TodoWrite')).toBe(true);
    expect(byName.has('UpdatePlan')).toBe(true);

    const policy = new PolicyEngine({ approvalMode: 'default' });
    expect(policy.evaluate('TodoWrite', { todos: [] }, [process.cwd()]).decision).toBe('allow');
    expect(policy.evaluate('UpdatePlan', { steps: [] }, [process.cwd()]).decision).toBe('allow');

    await byName.get('TodoWrite')!.execute('tw_1', {
      title: 'Refactor Auth',
      todos: [
        { id: '1', content: 'Inspect auth service', status: 'completed' },
        { id: '2', content: 'Patch token refresh', status: 'in_progress', activeForm: 'Patching token refresh' },
        { id: '3', content: 'Run unit tests', status: 'pending' },
      ],
    });
    expect(published).toHaveLength(1);
    expect(published[0].title).toBe('Refactor Auth');
    expect(published[0].items).toHaveLength(3);
    expect(published[0].items[1].activeForm).toBe('Patching token refresh');

    await byName.get('UpdatePlan')!.execute('up_1', {
      title: 'Plan v2',
      steps: [
        { step: 'Step A', status: 'completed' },
        { step: 'Step B', status: 'in_progress' },
      ],
    });
    expect(published).toHaveLength(2);
    expect(published[1].items[0].status).toBe('completed');
    expect(published[1].items[1].status).toBe('in_progress');
  });
});

function makeStreamingAssistant(
  model: Model<Api>,
  opts: {
    thinkingChunks?: string[];
    textChunks?: string[];
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    stopReason: AssistantMessage['stopReason'];
  },
) {
  const content: AssistantMessage['content'] = [];
  if (opts.thinkingChunks?.length) {
    content.push({ type: 'thinking', thinking: opts.thinkingChunks.join('') });
  }
  if (opts.textChunks?.length) {
    content.push({ type: 'text', text: opts.textChunks.join('') });
  }
  for (const tc of opts.toolCalls ?? []) {
    content.push({ type: 'toolCall', id: tc.id, name: tc.name, arguments: tc.arguments });
  }
  const finalMsg: AssistantMessage = {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 400,
      output: 120,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 520,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: opts.stopReason,
    timestamp: Date.now(),
  };

  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'start', partial: finalMsg });
  if (opts.thinkingChunks?.length) {
    stream.push({ type: 'thinking_start', contentIndex: 0, partial: finalMsg });
    for (const chunk of opts.thinkingChunks) {
      stream.push({ type: 'thinking_delta', contentIndex: 0, delta: chunk, partial: finalMsg });
    }
    stream.push({
      type: 'thinking_end',
      contentIndex: 0,
      content: opts.thinkingChunks.join(''),
      partial: finalMsg,
    });
  }
  if (opts.textChunks?.length) {
    const idx = opts.thinkingChunks?.length ? 1 : 0;
    stream.push({ type: 'text_start', contentIndex: idx, partial: finalMsg });
    for (const chunk of opts.textChunks) {
      stream.push({ type: 'text_delta', contentIndex: idx, delta: chunk, partial: finalMsg });
    }
    stream.push({
      type: 'text_end',
      contentIndex: idx,
      content: opts.textChunks.join(''),
      partial: finalMsg,
    });
  }
  if (opts.stopReason === 'error' || opts.stopReason === 'aborted') {
    stream.push({ type: 'error', reason: opts.stopReason, error: finalMsg });
  } else {
    stream.push({ type: 'done', reason: opts.stopReason, message: finalMsg });
  }
  stream.end(finalMsg);
  return stream;
}

describe('REQ-02 AgentRunner end-to-end reasoning, pre-action intent, and dynamic checklist', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function waitForDone(events: ExtensionEventMessage[], timeoutMs = 10_000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const done = events.find((e) => e.kind === 'event:assistantDone');
      if (done) return done;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('Timed out waiting for event:assistantDone');
  }

  it('activates reasoning effort, streams thinking with thinkingEnd, enforces intent prompt, and updates live Checklist', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req02-'));
    tempDirs.push(cwd);
    await fs.writeFile(path.join(cwd, 'hello.ts'), 'export const x = 1;\n', 'utf8');

    const events: ExtensionEventMessage[] = [];
    const seenReasoningOptions: Array<SimpleStreamOptions['reasoning']> = [];
    let seenSystemPrompt = '';
    let step = 0;

    const session: SessionDetail = {
      id: 'sess_req02',
      title: 'REQ-02 Test',
      workspaceKey: 'test',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messageCount: 0,
      messages: [],
      agentMessages: [],
    };
    const profile: ModelProfile = {
      id: 'p_claude',
      name: 'Claude',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      modelId: 'custom-model-alias',
    };
    const prefs: ThinkingPreferences = {
      reasoningEffort: 'high',
      displayMode: 'auto-collapse',
    };

    const runner = new AgentRunner(
      { resolveActiveProfile: async () => ({ profile, apiKey: 'test-key' }) } as never,
      new PolicyEngine({ approvalMode: 'silent-safe' }),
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
        saveActivePlan: async (plan: TaskPlanState) => {
          session.activePlan = plan;
        },
      } as never,
      {
        getWorkspaceRoots: () => [cwd],
        buildPromptWithContext: (text: string) => ({ prompt: text, labels: [] }),
        toRelativePath: (abs: string) => path.relative(cwd, abs),
      } as never,
      { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
      (evt) => events.push(evt),
      {
        thinkingPrefsOverride: () => prefs,
        streamFnOverride: (model, ctx: Context, opts?: SimpleStreamOptions) => {
          step += 1;
          seenReasoningOptions.push(opts?.reasoning);
          seenSystemPrompt = ctx.systemPrompt ?? '';

          if (step === 1) {
            return makeStreamingAssistant(model, {
              thinkingChunks: ['Need to publish a checklist ', 'and inspect hello.ts first.'],
              textChunks: ['I will create a task checklist and read `hello.ts` first.'],
              toolCalls: [
                {
                  id: 'tc_todo_1',
                  name: 'TodoWrite',
                  arguments: {
                    title: 'Inspect hello.ts',
                    todos: [
                      { id: '1', content: 'Read hello.ts', status: 'in_progress' },
                      { id: '2', content: 'Summarize findings', status: 'pending' },
                    ],
                  },
                },
                {
                  id: 'tc_read_1',
                  name: 'Read',
                  arguments: { file_path: 'hello.ts' },
                },
              ],
              stopReason: 'toolUse',
            });
          }

          if (step === 2) {
            return makeStreamingAssistant(model, {
              textChunks: ['Updating the checklist to mark both steps completed.'],
              toolCalls: [
                {
                  id: 'tc_todo_2',
                  name: 'TodoWrite',
                  arguments: {
                    title: 'Inspect hello.ts',
                    todos: [
                      { id: '1', content: 'Read hello.ts', status: 'completed' },
                      { id: '2', content: 'Summarize findings', status: 'completed' },
                    ],
                  },
                },
              ],
              stopReason: 'toolUse',
            });
          }

          return makeStreamingAssistant(model, {
            textChunks: ['All done: `hello.ts` exports `x = 1`.'],
            stopReason: 'stop',
          });
        },
      },
    );

    await runner.sendMessage('Inspect hello.ts and summarize');
    await waitForDone(events);

    // 1. Reasoning effort was activated (not hardcoded 'off')
    expect(seenReasoningOptions[0]).toBe('high');
    // 2. Built-in instructions cover intent, progress and final reporting.
    expect(seenSystemPrompt).toContain('Pre-Action Intent');
    expect(seenSystemPrompt).toContain('TodoWrite');
    expect(seenSystemPrompt).toContain('Task Completion Summary');
    expect(seenSystemPrompt).toContain('implementation approach');
    expect(seenSystemPrompt).toContain('verification results');
    // 3. Thinking deltas & thinkingEnd emitted cleanly
    expect(events.some((e) => e.kind === 'event:thinkingDelta')).toBe(true);
    expect(events.some((e) => e.kind === 'event:thinkingEnd')).toBe(true);
    // 4. Checklist updated dynamically twice (in_progress -> completed) and persisted
    const planEvents = events.filter((e) => e.kind === 'event:planUpdate');
    expect(planEvents).toHaveLength(2);
    expect(session.activePlan?.items.every((i) => i.status === 'completed')).toBe(true);

    const assistantMsg = session.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.thinking).toContain('Need to publish a checklist');
    expect(assistantMsg?.plan?.items).toHaveLength(2);
    expect(assistantMsg?.plan?.items[1].status).toBe('completed');
    const firstThinkSeg = assistantMsg?.segments?.find((s) => s.type === 'thinking');
    expect(firstThinkSeg && firstThinkSeg.type === 'thinking' && firstThinkSeg.isComplete).toBe(true);
  });
});
