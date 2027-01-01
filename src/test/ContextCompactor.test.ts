import type { AgentMessage } from '@mariozechner/pi-agent-core';
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@mariozechner/pi-ai';
import { describe, expect, it, vi } from 'vitest';
import { appendCompactionNotice, COMPACTION_SUMMARY_TAG } from '../shared/compaction.js';
import type { CompactionNotice } from '../shared/types.js';
import {
  ContextCompactor,
  describeContext,
  estimateMessageTokens,
  estimateContextTokens,
  findSafeSplitIndex,
  inferModelContextWindow,
  isContextOverflowError,
  pruneToolOutputsL1,
} from '../extension/agent/ContextCompactor.js';

function makeUser(text: string, ts = 1): UserMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: ts };
}

function makeAssistantWithTool(
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  inputTokens = 0,
  outputTokens = 0,
  cacheRead = 0,
  ts = 2,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'toolCall', id: toolCallId, name: toolName, arguments: args }],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    usage: {
      input: inputTokens,
      output: outputTokens,
      cacheRead,
      cacheWrite: 0,
      totalTokens: inputTokens + outputTokens + cacheRead,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: ts,
  };
}

function makeToolResult(
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
  ts = 3,
): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    isError,
    timestamp: ts,
  };
}

describe('ContextCompactor utilities', () => {
  it('counts only effective context, not usage from before compaction', () => {
    const summary = makeUser(`${COMPACTION_SUMMARY_TAG}\nsummary`);
    const user = makeUser('继续');
    const assistant = makeAssistantWithTool('id', 'Read', {}, 100_000);
    const result = makeToolResult('id', 'Read', 'file contents');
    const messages = [summary, user, assistant, result];
    const usage = describeContext(messages, 128_000, 500);
    expect(usage.parts).toEqual({ system: 500, summary: estimateMessageTokens(summary),
      user: estimateMessageTokens(user), assistant: estimateMessageTokens(assistant), tools: estimateMessageTokens(result) });
    expect(usage.total).toBe(messages.reduce((sum, m) => sum + estimateMessageTokens(m), 500));
    expect(describeContext([], 128_000).total).toBe(0);
  });

  it('infers context windows accurately across model families and detects overflow errors', () => {
    expect(inferModelContextWindow('gemini-2.5-pro')).toBe(1_000_000);
    expect(inferModelContextWindow('claude-sonnet-4-5')).toBe(200_000);
    expect(inferModelContextWindow('gpt-4o')).toBe(128_000);
    expect(inferModelContextWindow('gpt-5')).toBe(400_000);

    expect(isContextOverflowError('prompt is too long: 210000 tokens > 200000 maximum')).toBe(true);
    expect(isContextOverflowError('This model maximum context length is 128000 tokens (context_length_exceeded)')).toBe(true);
    expect(isContextOverflowError('Request timed out')).toBe(false);
  });

  it('estimates real context tokens using provider-reported usage including prompt cache', () => {
    const messages: AgentMessage[] = [
      makeUser('Inspect auth module'),
      makeAssistantWithTool('tc1', 'Read', { file_path: 'auth.ts' }, 40_000, 1_500, 80_000),
      makeToolResult('tc1', 'Read', 'a'.repeat(3_600)), // ~1,000 delta tokens
    ];

    const est = estimateContextTokens(messages, 2_000);
    expect(est.hasProviderUsage).toBe(true);
    // 40_000 + 1_500 + 80_000 = 121_500 + ~1_012 delta
    expect(est.totalTokens).toBeGreaterThanOrEqual(122_000);
    expect(est.totalTokens).toBeLessThan(125_000);
  });

  it('L1 pruning deduplicates superseded Reads and compacts verbose older tool outputs while preserving recent tail', () => {
    const bigFile = Array.from({ length: 80 }, (_, i) => `${i + 1} | const line_${i} = "${'x'.repeat(40)}";`).join('\n');
    const messages: AgentMessage[] = [
      makeUser('Refactor auth'),
      makeAssistantWithTool('tc_r1', 'Read', { file_path: 'src/auth.ts', offset: 1 }),
      makeToolResult('tc_r1', 'Read', bigFile),
      makeAssistantWithTool('tc_g1', 'Grep', { pattern: 'token' }),
      makeToolResult('tc_g1', 'Grep', Array.from({ length: 60 }, (_, i) => `src/f${i}.ts:${i}: token`).join('\n')),
      // Recent messages (last 4 preserved verbatim)
      makeAssistantWithTool('tc_r2', 'Read', { file_path: 'src/auth.ts', offset: 1 }),
      makeToolResult('tc_r2', 'Read', bigFile),
      makeAssistantWithTool('tc_b1', 'Bash', { command: 'pnpm test' }),
      makeToolResult('tc_b1', 'Bash', 'all tests passed'),
    ];

    const res = pruneToolOutputsL1(messages, { preserveRecentCount: 4 });
    expect(res.prunedCount).toBe(2);
    expect(res.savedTokens).toBeGreaterThan(500);

    // Earlier Read of src/auth.ts was superseded by tc_r2
    const r1Text = ((res.messages[2] as ToolResultMessage).content[0] as { text: string }).text;
    expect(r1Text).toContain('superseded by later Read of src/auth.ts');

    // Earlier Grep was compacted
    const g1Text = ((res.messages[4] as ToolResultMessage).content[0] as { text: string }).text;
    expect(g1Text).toContain('L1 compacted earlier Grep output');

    // Recent Read tc_r2 kept completely verbatim
    const r2Text = ((res.messages[6] as ToolResultMessage).content[0] as { text: string }).text;
    expect(r2Text).toBe(bigFile);
  });

  it('findSafeSplitIndex never splits an assistant toolCall from its toolResult', () => {
    const messages: AgentMessage[] = [
      makeUser('Start task'),
      makeAssistantWithTool('tc1', 'Read', { file_path: 'a.ts' }),
      makeToolResult('tc1', 'Read', 'a'.repeat(5000)),
      makeAssistantWithTool('tc2', 'Read', { file_path: 'b.ts' }),
      makeToolResult('tc2', 'Read', 'b'.repeat(5000)),
      makeAssistantWithTool('tc3', 'Edit', { file_path: 'b.ts' }),
      makeToolResult('tc3', 'Edit', 'ok'),
    ];

    const splitIdx = findSafeSplitIndex(messages, 500, 2);
    expect(splitIdx).toBeGreaterThan(0);
    // Kept slice must NEVER start with a toolResult
    expect(messages[splitIdx].role).not.toBe('toolResult');
  });
});

describe('ContextCompactor tiered L1 -> L2 & manual /compact', () => {
  it.each([
    [undefined, 70000, false], // 80% default
    [50000, 60000, true],     // provider limit below the usual 65% pruning threshold
    [90000, 82000, false],    // provider may allow a longer conversation
    [99999, 90000, true],     // reserve output space even for a high provider limit
    [872000, 82000, true],    // extended-window limit is ignored
  ] as const)('respects a safe upstream limit of %s at %s tokens', async (limit, tokens, compact) => {
    const summarizeFn = vi.fn(async () => 'summary');
    const compactor = new ContextCompactor({
      modelMeta: { id: 'test', provider: 'anthropic', api: 'anthropic-messages', contextWindow: 100000 },
      autoCompactTokenLimit: limit, outputReserveTokens: 12000, fixedOverheadTokens: 0, summarizeFn,
    });
    const messages: AgentMessage[] = Array.from({ length: 16 }, () => makeUser('message '.repeat(1000)));
    messages.push(makeAssistantWithTool('end', 'Read', {}, tokens), makeToolResult('end', 'Read', 'done'));
    await compactor.transformContext(messages);
    expect(summarizeFn).toHaveBeenCalledTimes(compact ? 1 : 0);
  });

  it('escalates from L1 to L2 semantic summary near window threshold and caches prefix across subsequent turns', async () => {
    const notices: CompactionNotice[] = [];
    const summarizeFn = vi.fn(async () => {
      return [
        '### 1. User Goal & Constraints',
        'Refactor authentication middleware and pass all unit tests.',
        '### 2. Completed Changes & Key Files',
        '- Edited `src/auth.ts` to validate JWT expiry.',
      ].join('\n');
    });

    const compactor = new ContextCompactor({
      modelMeta: {
        id: 'claude-sonnet-4-5',
        api: 'anthropic-messages',
        provider: 'anthropic',
        contextWindow: 10_000, // Small window for fast deterministic trigger
      },
      l1ThresholdRatio: 0.6,
      l2ThresholdRatio: 0.75,
      keepTailRatio: 0.2,
      l1PreserveRecentCount: 4,
      l2MinKeepMessages: 2,
      fixedOverheadTokens: 500,
      summarizeFn,
      onCompacted: (n) => notices.push(n),
    });

    // Build a long history with ~9,000+ estimated tokens
    const rawMessages: AgentMessage[] = [makeUser('Fix authentication flow across the repo')];
    for (let i = 0; i < 10; i++) {
      rawMessages.push(
        makeAssistantWithTool(
          `tc_${i}`,
          'Read',
          { file_path: `src/mod_${i}.ts` },
          i === 9 ? 8_500 : 0,
          i === 9 ? 300 : 0,
        ),
      );
      rawMessages.push(makeToolResult(`tc_${i}`, 'Read', `file ${i} content:\n${'code '.repeat(800)}`));
    }

    const compacted1 = await compactor.transformContext(rawMessages);
    expect(summarizeFn).toHaveBeenCalledTimes(1);
    expect(notices.some((n) => n.level === 'L2')).toBe(true);
    expect(compacted1.length).toBeLessThan(rawMessages.length);
    // First message is the semantic summary
    const firstText = ((compacted1[0] as UserMessage).content[0] as { text: string }).text;
    expect(firstText).toContain('[VeloCode Context Summary]');
    expect(firstText).toContain('Refactor authentication middleware');
    // No orphaned toolResult at head
    expect(compacted1.some((m, idx) => idx === 0 && m.role === 'toolResult')).toBe(false);

    // Subsequent turn adds 2 small messages -> should reuse cached compactedPrefix WITHOUT calling summarizeFn again!
    const nextRaw = [
      ...rawMessages,
      makeAssistantWithTool('tc_10', 'Bash', { command: 'pnpm test' }, 2_000, 100),
      makeToolResult('tc_10', 'Bash', 'all passed'),
    ];
    const compacted2 = await compactor.transformContext(nextRaw);
    expect(summarizeFn).toHaveBeenCalledTimes(1);
    expect(compacted2.length).toBe(compacted1.length + 2);
  });

  it('falls back cleanly to extractive summary if LLM summarizer fails and supports manual /compact', async () => {
    const failingSummarizer = vi.fn(async () => {
      throw new Error('upstream 503');
    });

    const compactor = new ContextCompactor({
      modelMeta: {
        id: 'gpt-4o',
        api: 'openai-completions',
        provider: 'openai',
        contextWindow: 128_000,
      },
      summarizeFn: failingSummarizer,
    });

    const rawMessages: AgentMessage[] = [
      makeUser('Fix bug in src/router.ts'),
      makeAssistantWithTool('tc1', 'Read', { file_path: 'src/router.ts' }),
      makeToolResult('tc1', 'Read', 'x'.repeat(6000)),
      makeAssistantWithTool('tc2', 'Edit', { file_path: 'src/router.ts' }),
      makeToolResult('tc2', 'Edit', 'Applied 1 edit'),
      makeAssistantWithTool('tc3', 'Bash', { command: 'pnpm test' }),
      makeToolResult('tc3', 'Bash', 'Command exited with code 1: TypeError in router', true),
    ];

    const res = await compactor.compactNow(rawMessages, {
      focus: 'router TypeError',
      level: 'manual',
      keepMessages: 2,
    });
    expect(res).not.toBeNull();
    expect(res!.notice.level).toBe('manual');
    expect(res!.notice.afterTokens).toBeLessThan(res!.notice.beforeTokens);
    expect(res!.notice.summaryPreview).toContain('router TypeError');
    expect(res!.notice.summaryPreview).toContain('src/router.ts');
  });

  it('persists L1 pruning across subsequent turns without re-triggering spam notices or inflating beforeTokens', async () => {
    const notices: CompactionNotice[] = [];
    const compactor = new ContextCompactor({
      modelMeta: {
        id: 'gemini-2.5-pro',
        api: 'google-generative-ai',
        provider: 'google',
        contextWindow: 100_000,
      },
      l1ThresholdRatio: 0.65,
      l2ThresholdRatio: 0.85,
      l1PreserveRecentCount: 4,
      fixedOverheadTokens: 500,
      onCompacted: (n) => notices.push(n),
    });

    // Build raw history exceeding 65k tokens via large older Read outputs
    const rawMessages: AgentMessage[] = [makeUser('Audit entire repo')];
    const bigFile = Array.from({ length: 400 }, (_, i) => `${i + 1} | const v${i} = "${'x'.repeat(70)}";`).join('\n');
    for (let i = 0; i < 10; i++) {
      rawMessages.push(
        makeAssistantWithTool(
          `tc_${i}`,
          'Read',
          { file_path: `src/file_${i}.ts` },
          i === 9 ? 66_000 : 0,
          i === 9 ? 200 : 0,
        ),
      );
      rawMessages.push(makeToolResult(`tc_${i}`, 'Read', bigFile));
    }

    // Turn 1: crosses 65k threshold -> triggers L1 pruning once
    const afterTurn1 = await compactor.transformContext(rawMessages);
    expect(notices).toHaveLength(1);
    expect(notices[0].level).toBe('L1');
    expect(notices[0].beforeTokens).toBeGreaterThanOrEqual(65_000);
    expect(notices[0].afterTokens).toBeLessThan(35_000);

    // Subsequent turns append new tool calls (including a turn where provider usage is reported AND a turn where usage=0)
    const nextRaw1: AgentMessage[] = [
      ...rawMessages,
      makeAssistantWithTool('tc_10', 'Read', { file_path: 'src/next_1.ts' }, 20_000, 150),
      makeToolResult('tc_10', 'Read', 'small file content 1'),
    ];
    const afterTurn2 = await compactor.transformContext(nextRaw1);
    expect(notices).toHaveLength(1); // Must NOT emit duplicate L1 notice!
    // Earlier pruned toolResult must remain pruned in subsequent transformContext & getEffectiveMessages
    const firstReadAfterTurn2 = ((afterTurn2[2] as ToolResultMessage).content[0] as { text: string }).text;
    expect(firstReadAfterTurn2).toContain('L1 compacted earlier Read output');

    const nextRaw2: AgentMessage[] = [
      ...nextRaw1,
      makeAssistantWithTool('tc_11', 'Read', { file_path: 'src/next_2.ts' }, 0, 0),
      makeToolResult('tc_11', 'Read', 'small file content 2'),
    ];
    await compactor.transformContext(nextRaw2);
    expect(notices).toHaveLength(1); // Still no duplicate L1 notice!

    // End-of-turn persistence via getEffectiveMessages keeps L1-pruned content
    const persisted = compactor.getEffectiveMessages(nextRaw2);
    const firstReadPersisted = ((persisted[2] as ToolResultMessage).content[0] as { text: string }).text;
    expect(firstReadPersisted).toContain('L1 compacted earlier Read output');
  });

  it('coalesces consecutive L1 notices via appendCompactionNotice while keeping L2/manual distinct', () => {
    const list: CompactionNotice[] = [];
    appendCompactionNotice(list, {
      level: 'L1',
      beforeTokens: 140_000,
      afterTokens: 135_000,
      compactedMessagesCount: 5,
      timestamp: 100,
    });
    appendCompactionNotice(list, {
      level: 'L1',
      beforeTokens: 138_000,
      afterTokens: 136_000,
      compactedMessagesCount: 2,
      timestamp: 200,
    });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      level: 'L1',
      beforeTokens: 143_000, // 136k + (5k + 2k) cumulative saved
      afterTokens: 136_000,
      compactedMessagesCount: 7,
      timestamp: 200,
    });

    appendCompactionNotice(list, {
      level: 'L2',
      beforeTokens: 162_000,
      afterTokens: 40_000,
      compactedMessagesCount: 20,
      summaryPreview: 'Summary text',
      timestamp: 300,
    });
    expect(list).toHaveLength(2);
    expect(list[1].level).toBe('L2');
  });
});
