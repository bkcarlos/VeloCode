import { COMPACTION_SUMMARY_TAG, STEERING_PROMPT_PREFIX } from '../shared/compaction.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({}));

import type { ChatMessage, SessionDetail, SessionSummary } from '../shared/types.js';
import {
  deriveSessionTitle,
  detectGitBranch,
  SessionManager,
  sliceAgentMessagesForTurn,
} from '../extension/session/SessionManager.js';
import { SessionSearchIndex } from '../extension/session/SessionSearchIndex.js';

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeFakeContext(storageDir: string) {
  return {
    globalStorageUri: { fsPath: storageDir },
  } as unknown as import('vscode').ExtensionContext;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

it('persists model switches per session and restores the selection at a fork point', async () => {
  const context = makeFakeContext(await makeTempDir('vc-model-store-'));
  const workspace = await makeTempDir('vc-model-ws-');
  const mgr = new SessionManager(context, workspace);
  const a = { profileId: 'p1', modelId: 'alpha' };
  const b = { profileId: 'p1', modelId: 'beta' };
  const c = { profileId: 'p2', modelId: 'beta' };
  const first = await mgr.createSession();
  await mgr.rememberModel(a);
  expect(first.messages).toHaveLength(0);
  const switchAB = await mgr.rememberModel(b, 'alpha → beta');
  expect(switchAB).toMatchObject({ role: 'system', modelSwitch: { from: a, to: b } });
  expect(await mgr.rememberModel(b, 'duplicate')).toBeUndefined();
  await mgr.appendMessage({ id: 'u1', role: 'user', content: 'First question', createdAt: Date.now() });
  expect(first.title).toBe(deriveSessionTitle('First question'));
  await mgr.rememberModel(c, 'p1 → p2');
  const second = await mgr.createSession();
  await mgr.rememberModel(a);

  const reopened = new SessionManager(context, workspace);
  const loaded = await reopened.selectSession(first.id);
  expect(loaded.selectedModel).toEqual(c);
  expect(loaded.messages).toHaveLength(3);
  expect(loaded.messages[0]).toEqual(switchAB);
  expect(loaded.agentMessages).toBeUndefined();
  const fork = await reopened.forkSession(first.id, 'u1');
  expect(fork.activeSession.selectedModel).toEqual(b);
  expect(fork.activeSession.messages).toHaveLength(2);
  expect(await reopened.selectSession(second.id)).toMatchObject({ selectedModel: a, messages: [] });
});

it('keeps steering in the original turn and never forks future summaries into earlier turns', () => {
  const ui: ChatMessage[] = ['q1', 'a1', 'q2', 'a2', 'q3', 'a3'].map((content, i) => ({
    id: content, content, createdAt: i, role: i % 2 ? 'assistant' : 'user',
  }));
  const steer = { role: 'user', content: [{ type: 'text', text: STEERING_PROMPT_PREFIX + '\nstop' }] };
  const raw = [ui[0], steer, ...ui.slice(1)];
  expect(sliceAgentMessagesForTurn(ui, raw, 1)).toEqual(raw.slice(0, 3));
  expect(sliceAgentMessagesForTurn(ui, raw, 2)).toEqual(raw.slice(0, 4));
  const compact = [{ role: 'user', content: COMPACTION_SUMMARY_TAG + ' future' }, ui[3], ...ui.slice(4)];
  const early = sliceAgentMessagesForTurn(ui, compact, 1);
  expect(early).toHaveLength(2);
  expect(JSON.stringify(early)).not.toContain('future');
  expect(sliceAgentMessagesForTurn(ui, compact, 4)).toEqual(compact.slice(0, 3));
});

describe('REQ-14 History Conversation Management', () => {
  it('indexes and searches 10,000 messages in well under 300ms with highlighted snippets', async () => {
    const baseDir = await makeTempDir('vc-search-10k-');
    const index = new SessionSearchIndex(baseDir);

    const totalSessions = 200;
    const msgsPerSession = 50; // 10,000 total messages
    const targetSessionId = 'sess_target_err';

    for (let s = 0; s < totalSessions; s++) {
      const id = s === 137 ? targetSessionId : `sess_${s}`;
      const messages: ChatMessage[] = [];
      for (let m = 0; m < msgsPerSession; m++) {
        const isNeedle = s === 137 && m === 27;
        messages.push({
          id: `m_${s}_${m}`,
          role: m % 2 === 0 ? 'user' : 'assistant',
          content: isNeedle
            ? 'Investigating Error: ECONNRESET_POOL_EXHAUSTED at src/db/connectionPool.ts:142 during checkout transaction.'
            : `Regular discussion turn ${m} in session ${s} about frontend layout, state management, and button spacing.`,
          createdAt: 1_700_000_000_000 + s * 1000 + m,
        });
      }
      const summary: SessionSummary = {
        id,
        title: s === 137 ? 'Checkout DB outage debugging' : `Session ${s}`,
        workspaceKey: 'ws_main',
        createdAt: 1_700_000_000_000 + s * 1000,
        updatedAt: 1_700_000_000_000 + s * 1000 + 50,
        messageCount: messages.length,
      };
      const detail: SessionDetail = { ...summary, messages };
      index.indexSession(detail, summary);
    }

    const t0 = performance.now();
    const hits = index.search('ECONNRESET_POOL_EXHAUSTED src/db/connectionPool.ts', {
      workspaceKey: 'ws_main',
      limit: 10,
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(300);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].session.id).toBe(targetSessionId);
    expect(hits[0].snippets.length).toBeGreaterThan(0);
    expect(hits[0].snippets[0].highlights.length).toBeGreaterThan(0);
    const [hStart, hEnd] = hits[0].snippets[0].highlights[0];
    expect(hits[0].snippets[0].text.slice(hStart, hEnd).toLowerCase()).toContain('econnreset');
  });

  it('matches CJK text, error previews in tool calls, and persists index to disk', async () => {
    const baseDir = await makeTempDir('vc-search-cjk-');
    const idx1 = new SessionSearchIndex(baseDir);
    const summary: SessionSummary = {
      id: 'sess_cjk',
      title: '排查内存泄漏问题',
      workspaceKey: 'ws_1',
      createdAt: 1000,
      updatedAt: 2000,
      messageCount: 2,
    };
    const detail: SessionDetail = {
      ...summary,
      messages: [
        { id: 'u1', role: 'user', content: '线上出现内存泄漏，帮忙定位', createdAt: 1000 },
        {
          id: 'a1',
          role: 'assistant',
          content: '我检查了事件监听器。',
          createdAt: 2000,
          toolCalls: [
            {
              toolUseId: 'tc1',
              toolName: 'Bash',
              input: { command: 'pnpm test' },
              status: 'error',
              resultPreview: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
              startedAt: 1500,
            },
          ],
        },
      ],
    };
    idx1.indexSession(detail, summary);
    await idx1.flush();

    const idx2 = new SessionSearchIndex(baseDir);
    await idx2.ensureLoaded();
    const cjkHits = idx2.search('内存泄漏', { workspaceKey: 'ws_1' });
    expect(cjkHits).toHaveLength(1);
    expect(cjkHits[0].session.id).toBe('sess_cjk');

    const toolErrHits = idx2.search('heap out of memory', { workspaceKey: 'ws_1' });
    expect(toolErrHits).toHaveLength(1);
    expect(toolErrHits[0].snippets.some((s) => s.role === 'tool')).toBe(true);
  });

  it('forks cleanly at turn 3 with synchronized UI messages and agentMessages without mutating original', async () => {
    const storageDir = await makeTempDir('vc-sess-fork-');
    const wsDir = await makeTempDir('vc-ws-fork-');
    const mgr = new SessionManager(makeFakeContext(storageDir), wsDir);

    const orig = await mgr.createSession('Original Session');
    const agentMsgs: unknown[] = [];

    for (let turn = 1; turn <= 5; turn++) {
      await mgr.appendMessage({
        id: `u_${turn}`,
        role: 'user',
        content: `Turn ${turn} prompt`,
        createdAt: turn * 100,
      });
      await mgr.appendMessage({
        id: `a_${turn}`,
        role: 'assistant',
        content: `Turn ${turn} answer`,
        createdAt: turn * 100 + 50,
      });
      agentMsgs.push(
        { role: 'user', content: `Turn ${turn} prompt` },
        { role: 'assistant', content: [{ type: 'toolCall', id: `tc_${turn}`, name: 'Read' }] },
        { role: 'toolResult', toolCallId: `tc_${turn}`, content: `result ${turn}` },
        { role: 'assistant', content: [{ type: 'text', text: `Turn ${turn} answer` }] },
      );
    }
    await mgr.saveAgentMessages(agentMsgs);

    const { activeSession: forked } = await mgr.forkSession(orig.id, 'a_3');

    // Forked session contains exactly turns 1..3 (6 UI messages, 12 agentMessages)
    expect(forked.id).not.toBe(orig.id);
    expect(forked.parentSessionId).toBe(orig.id);
    expect(forked.title).toBe('Original Session (Fork #3)');
    expect(forked.messages.map((m) => m.id)).toEqual(['u_1', 'a_1', 'u_2', 'a_2', 'u_3', 'a_3']);
    expect(forked.agentMessages).toHaveLength(12);
    expect((forked.agentMessages![11] as { content: Array<{ text: string }> }).content[0].text).toBe(
      'Turn 3 answer',
    );

    // Original session is untouched on disk
    const reloadedOrig = await mgr.readSessionFile(orig.id);
    expect(reloadedOrig).not.toBeNull();
    expect(reloadedOrig!.messages).toHaveLength(10);
    expect(reloadedOrig!.agentMessages).toHaveLength(20);
  });

  it('supports workspace isolation vs all-projects listing, pin, archive, rename, batch delete & export', async () => {
    const storageDir = await makeTempDir('vc-sess-mgmt-');
    const wsA = await makeTempDir('vc-ws-a-');
    const wsB = await makeTempDir('vc-ws-b-');

    // Fake .git/HEAD in wsA
    await fs.mkdir(path.join(wsA, '.git'), { recursive: true });
    await fs.writeFile(path.join(wsA, '.git', 'HEAD'), 'ref: refs/heads/feat/history\n', 'utf8');
    expect(await detectGitBranch(wsA)).toBe('feat/history');

    const mgr = new SessionManager(makeFakeContext(storageDir), wsA);
    const s1 = await mgr.createSession();
    await mgr.appendMessage({
      id: 'm1',
      role: 'user',
      content: 'Fix `auth.ts` token refresh race condition',
      createdAt: 1000,
    });
    await mgr.appendMessage({
      id: 'm2',
      role: 'assistant',
      content: 'Patched mutex lock.',
      createdAt: 1100,
      fileChanges: [
        {
          id: 'fc1',
          turnId: 't1',
          filePath: path.join(wsA, 'src/auth.ts'),
          relativePath: 'src/auth.ts',
          status: 'modified',
          addedLines: 8,
          removedLines: 2,
        },
      ],
    });
    expect(s1.title).toBe(deriveSessionTitle('Fix `auth.ts` token refresh race condition'));
    expect(s1.gitBranch).toBe('feat/history');
    expect(s1.changedFilesCount).toBe(1);

    const s2 = await mgr.createSession('Second Chat');
    await mgr.setSessionPinned(s1.id, true);
    const listedA = await mgr.listSessions({ scope: 'workspace' });
    expect(listedA[0].id).toBe(s1.id);
    expect(listedA[0].pinned).toBe(true);

    // Rename & archive
    await mgr.renameSession(s2.id, 'Renamed Chat');
    await mgr.setSessionArchived(s2.id, true);
    expect((await mgr.listSessions({ scope: 'workspace' })).map((s) => s.id)).toEqual([s1.id]);
    expect((await mgr.listSessions({ scope: 'workspace', includeArchived: true })).length).toBe(2);

    // Switch to workspace B and verify isolation + scope: 'all'
    mgr.setWorkspaceRoot(wsB);
    const sB = await mgr.createSession('Workspace B Chat');
    expect((await mgr.listSessions({ scope: 'workspace' })).map((s) => s.id)).toEqual([sB.id]);
    const all = await mgr.listSessions({ scope: 'all', includeArchived: true });
    expect(all.map((s) => s.id).sort()).toEqual([s1.id, s2.id, sB.id].sort());

    // Export Markdown & JSON
    const md = await mgr.exportSession(s1.id, 'markdown', s1.workspaceKey);
    expect(md?.content).toContain('# Fix auth.ts token refresh race condition');
    expect(md?.content).toContain('`src/auth.ts`');
    const json = await mgr.exportSession(s1.id, 'json', s1.workspaceKey);
    expect(JSON.parse(json!.content).id).toBe(s1.id);

    // Batch delete across workspaces
    await mgr.deleteSessions([
      { id: s1.id, workspaceKey: s1.workspaceKey },
      { id: s2.id, workspaceKey: s2.workspaceKey },
    ]);
    const remainingAll = await mgr.listSessions({ scope: 'all', includeArchived: true });
    expect(remainingAll.map((s) => s.id)).toEqual([sB.id]);

    // Direct helper check for user-message fork slicing
    const slicedUserOnly = sliceAgentMessagesForTurn(
      [
        { id: 'u1', role: 'user', content: 'q1', createdAt: 1 },
        { id: 'a1', role: 'assistant', content: 'r1', createdAt: 2 },
        { id: 'u2', role: 'user', content: 'q2', createdAt: 3 },
      ],
      [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: 'r1' },
        { role: 'user', content: 'q2' },
        { role: 'assistant', content: 'r2' },
      ],
      2,
    );
    expect(slicedUserOnly).toHaveLength(3);
  });
});
