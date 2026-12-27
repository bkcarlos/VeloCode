import { COMPACTION_SUMMARY_TAG, STEERING_PROMPT_PREFIX } from '../../shared/compaction.js';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
  ChatMessage,
  FileChangeRecord,
  SessionDetail,
  SessionModel,
  SessionSearchResult,
  SessionSummary,
  TaskPlanState,
} from '../../shared/types.js';
import { SessionSearchIndex } from './SessionSearchIndex.js';

export function computeWorkspaceKey(workspaceRoot?: string): string {
  if (!workspaceRoot) {
    return 'global';
  }
  const normalized = path.resolve(workspaceRoot);
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Derives a clean semantic title from a user prompt (strips code fences, markdown headings,
 * leading filler/command prefixes, and normalizes whitespace).
 */
export function deriveSessionTitle(rawPrompt: string): string {
  const cleaned = rawPrompt
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'New Chat';
  const maxLen = 56;
  if (cleaned.length <= maxLen) return cleaned;
  // Prefer breaking on a sentence/clause boundary if near the limit
  const head = cleaned.slice(0, maxLen);
  const boundary = head.search(/[。！？.?!]\s*$/);
  if (boundary > 16) return head.slice(0, boundary + 1).trim();
  return `${head.trimEnd()}…`;
}

/**
 * Lightweight `.git/HEAD` reader — zero subprocess spawning, works instantaneously in sandboxes
 * and supports both standard repos and linked git worktrees.
 */
export async function detectGitBranch(workspaceRoot?: string): Promise<string | undefined> {
  if (!workspaceRoot) return undefined;
  let dir = path.resolve(workspaceRoot);
  for (let depth = 0; depth < 6; depth++) {
    const gitEntry = path.join(dir, '.git');
    try {
      const st = await fs.stat(gitEntry);
      let headPath: string;
      if (st.isDirectory()) {
        headPath = path.join(gitEntry, 'HEAD');
      } else {
        const ptr = (await fs.readFile(gitEntry, 'utf8')).trim();
        const m = /^gitdir:\s*(.+)$/i.exec(ptr);
        if (!m) return undefined;
        headPath = path.resolve(dir, m[1].trim(), 'HEAD');
      }
      const head = (await fs.readFile(headPath, 'utf8')).trim();
      const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
      if (refMatch) return refMatch[1].trim();
      if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7);
      return undefined;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return undefined;
}

export function countChangedFiles(messages: ChatMessage[]): number {
  const paths = new Set<string>();
  for (const msg of messages) {
    if (!msg.fileChanges) continue;
    for (const fc of msg.fileChanges) {
      if (fc.reverted || fc.reviewStatus === 'reverted') continue;
      paths.add(fc.relativePath || fc.filePath);
    }
  }
  return paths.size;
}

/**
 * Slices Pi Agent's `agentMessages` in lockstep with UI `messages` up to `upToMessageId`.
 * Each user turn in `agentMessages` starts with `{ role: 'user', ... }` followed by zero or more
 * `assistant` / `toolResult` messages until the next `user` message.
 */
export function sliceAgentMessagesForTurn(
  messages: ChatMessage[],
  agentMessages: unknown[] | undefined,
  upToIndex: number,
): unknown[] | undefined {
  if (!agentMessages) return undefined;
  const slicedUi = messages.slice(0, upToIndex + 1);
  const userTurnsInSlice = slicedUi.filter((m) => m.role === 'user').length;
  if (userTurnsInSlice === 0) return [];

  const lastUi = slicedUi[slicedUi.length - 1];
  const includeAssistantReply = lastUi?.role !== 'user';

  // Steering is persisted as a Pi user message, but belongs to the current UI turn.
  const starts: number[] = [];
  let compacted = false;
  agentMessages.forEach((raw, index) => {
    const entry = raw as { role?: string; content?: unknown } | null;
    if (entry?.role !== 'user') return;
    const text = Array.isArray(entry.content) ? entry.content.find(block => block?.type === 'text')?.text : entry.content;
    if (typeof text === 'string') {
      if (text.startsWith(STEERING_PROMPT_PREFIX)) return;
      if (index === 0 && text.startsWith(COMPACTION_SUMMARY_TAG)) {
        compacted = true;
        return;
      }
    }
    starts.push(index);
  });
  const missing = compacted ? Math.max(0, messages.filter(m => m.role === 'user').length - starts.length) : 0;
  const turn = userTurnsInSlice - missing - 1;
  if (turn < 0) {
    // An aggregate summary may contain future answers. Recover only the visible prefix.
    return slicedUi.filter(m => m.role !== 'system' && m.content).map(m => ({
      role: m.role,
      content: [{ type: 'text', text: m.content }],
      timestamp: m.createdAt,
      ...(m.role === 'assistant' ? {
        api: 'openai-completions', provider: 'velocode-history', model: m.modelId ?? 'history', stopReason: 'stop',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } : {}),
    }));
  }
  const end = includeAssistantReply ? starts[turn + 1] : starts[turn] !== undefined ? starts[turn] + 1 : undefined;
  return JSON.parse(JSON.stringify(agentMessages.slice(0, end)));
}

export function formatSessionAsMarkdown(detail: SessionDetail): string {
  const lines: string[] = [];
  lines.push(`# ${detail.title || 'New Chat'}`);
  lines.push('');
  const meta: string[] = [
    `- **Session ID**: \`${detail.id}\``,
    `- **Updated**: ${new Date(detail.updatedAt).toISOString()}`,
    `- **Messages**: ${detail.messages.length}`,
  ];
  if (detail.workspaceName) meta.push(`- **Workspace**: ${detail.workspaceName}`);
  if (detail.gitBranch) meta.push(`- **Git Branch**: \`${detail.gitBranch}\``);
  if (detail.changedFilesCount) meta.push(`- **Changed Files**: ${detail.changedFilesCount}`);
  lines.push(...meta, '', '---', '');

  for (const msg of detail.messages) {
    const roleLabel =
      msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : 'System';
    const stamp = new Date(msg.createdAt).toLocaleString();
    const modelNote = msg.modelId ? ` · \`${msg.modelId}\`` : '';
    lines.push(`## ${roleLabel} (${stamp}${modelNote})`, '');
    if (msg.content?.trim()) {
      lines.push(msg.content.trim(), '');
    }
    if (msg.toolCalls?.length) {
      lines.push('<details><summary>Tool calls (' + msg.toolCalls.length + ')</summary>', '');
      for (const tc of msg.toolCalls) {
        const target =
          (typeof tc.input?.file_path === 'string' && tc.input.file_path) ||
          (typeof tc.input?.path === 'string' && tc.input.path) ||
          (typeof tc.input?.command === 'string' && tc.input.command) ||
          '';
        lines.push(`- \`${tc.toolName}\`${target ? ` — \`${target}\`` : ''} (${tc.status})`);
      }
      lines.push('', '</details>', '');
    }
    if (msg.fileChanges?.length) {
      lines.push('**Modified Files:**');
      for (const fc of msg.fileChanges) {
        lines.push(`- \`${fc.relativePath}\` (+${fc.addedLines} / -${fc.removedLines})`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

function sortSessions(sessions: SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    return b.updatedAt - a.updatedAt;
  });
}

export class SessionManager {
  private readonly baseDir: string;
  private workspaceRoot?: string;
  private workspaceName?: string;
  private workspaceKey: string;
  private activeSession: SessionDetail | null = null;
  private readonly searchIndex: SessionSearchIndex;

  constructor(
    private readonly context: vscode.ExtensionContext,
    workspaceRoot?: string,
  ) {
    this.baseDir = path.join(context.globalStorageUri.fsPath, 'sessions');
    this.workspaceRoot = workspaceRoot;
    this.workspaceName = workspaceRoot ? path.basename(path.resolve(workspaceRoot)) : undefined;
    this.workspaceKey = computeWorkspaceKey(workspaceRoot);
    this.searchIndex = new SessionSearchIndex(this.baseDir);
  }

  setWorkspaceRoot(workspaceRoot?: string): void {
    this.workspaceRoot = workspaceRoot;
    this.workspaceName = workspaceRoot ? path.basename(path.resolve(workspaceRoot)) : undefined;
    this.workspaceKey = computeWorkspaceKey(workspaceRoot);
  }

  getWorkspaceKey(): string {
    return this.workspaceKey;
  }

  private getWorkspaceDir(wsKey = this.workspaceKey): string {
    return path.join(this.baseDir, wsKey);
  }

  private getIndexPath(wsKey = this.workspaceKey): string {
    return path.join(this.getWorkspaceDir(wsKey), 'index.json');
  }

  private getSessionPath(sessionId: string, wsKey = this.workspaceKey): string {
    return path.join(this.getWorkspaceDir(wsKey), `${sessionId}.json`);
  }

  private async ensureDir(wsKey = this.workspaceKey): Promise<void> {
    await fs.mkdir(this.getWorkspaceDir(wsKey), { recursive: true });
  }

  private async readWorkspaceIndex(wsKey: string): Promise<SessionSummary[]> {
    try {
      const raw = await fs.readFile(this.getIndexPath(wsKey), 'utf8');
      const parsed = JSON.parse(raw) as SessionSummary[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private async listAllWorkspaceKeys(): Promise<string[]> {
    try {
      const entries = await fs.readdir(this.baseDir, { withFileTypes: true });
      const keys = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      if (!keys.includes(this.workspaceKey)) keys.push(this.workspaceKey);
      return keys;
    } catch {
      return [this.workspaceKey];
    }
  }

  async listSessions(
    opts: { scope?: 'workspace' | 'all'; includeArchived?: boolean } = {},
  ): Promise<SessionSummary[]> {
    const scope = opts.scope ?? 'workspace';
    const includeArchived = opts.includeArchived ?? false;

    let raw: SessionSummary[];
    if (scope === 'all') {
      const keys = await this.listAllWorkspaceKeys();
      const chunks = await Promise.all(keys.map((k) => this.readWorkspaceIndex(k)));
      raw = chunks.flat();
    } else {
      raw = await this.readWorkspaceIndex(this.workspaceKey);
    }

    const filtered = includeArchived ? raw : raw.filter((s) => !s.archived);
    return sortSessions(filtered);
  }

  private async saveIndex(sessions: SessionSummary[], wsKey = this.workspaceKey): Promise<void> {
    await this.ensureDir(wsKey);
    await fs.writeFile(this.getIndexPath(wsKey), JSON.stringify(sessions, null, 2), 'utf8');
  }

  async loadOrCreateActiveSession(): Promise<{
    sessions: SessionSummary[];
    activeSession: SessionDetail;
  }> {
    if (this.activeSession && this.activeSession.workspaceKey === this.workspaceKey) {
      return {
        sessions: await this.listSessions(),
        activeSession: this.activeSession,
      };
    }

    const sessions = await this.listSessions();
    if (sessions.length > 0) {
      const loaded = await this.loadSession(sessions[0].id, sessions[0].workspaceKey);
      if (loaded) {
        this.activeSession = loaded;
        return { sessions, activeSession: loaded };
      }
    }

    const created = await this.createSession();
    return {
      sessions: await this.listSessions(),
      activeSession: created,
    };
  }

  async createSession(title = 'New Chat', parentSessionId?: string): Promise<SessionDetail> {
    const now = Date.now();
    const gitBranch = await detectGitBranch(this.workspaceRoot);
    const detail: SessionDetail = {
      id: `sess_${crypto.randomUUID().slice(0, 12)}`,
      title,
      workspaceKey: this.workspaceKey,
      workspaceName: this.workspaceName,
      workspaceRoot: this.workspaceRoot,
      gitBranch,
      changedFilesCount: 0,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      parentSessionId,
      messages: [],
    };
    this.activeSession = detail;
    await this.persistSession(detail);
    return detail;
  }

  async readSessionFile(id: string, wsKey = this.workspaceKey): Promise<SessionDetail | null> {
    try {
      const raw = await fs.readFile(this.getSessionPath(id, wsKey), 'utf8');
      const detail = JSON.parse(raw) as SessionDetail;
      for (const msg of detail.messages) {
        if (msg.isStreaming) {
          msg.isStreaming = false;
        }
      }
      return detail;
    } catch {
      return null;
    }
  }

  async loadSession(id: string, wsKey = this.workspaceKey): Promise<SessionDetail | null> {
    const detail = await this.readSessionFile(id, wsKey);
    if (!detail) return null;
    this.activeSession = detail;
    return detail;
  }

  async selectSession(id: string, wsKey?: string): Promise<SessionDetail> {
    const loaded = await this.loadSession(id, wsKey ?? this.workspaceKey);
    if (!loaded) {
      return this.createSession();
    }
    this.activeSession = loaded;
    return loaded;
  }

  async renameSession(
    id: string,
    title: string,
    wsKey = this.workspaceKey,
  ): Promise<{ sessions: SessionSummary[]; activeSession?: SessionDetail }> {
    const clean = title.trim().replace(/\s+/g, ' ').slice(0, 100);
    if (!clean) {
      return { sessions: await this.listSessions(), activeSession: this.activeSession ?? undefined };
    }
    const detail = await this.readSessionFile(id, wsKey);
    if (detail) {
      detail.title = clean;
      detail.updatedAt = Date.now();
      await this.persistSession(detail);
      if (this.activeSession?.id === id && this.activeSession.workspaceKey === wsKey) {
        this.activeSession.title = clean;
        this.activeSession.updatedAt = detail.updatedAt;
      }
    }
    return {
      sessions: await this.listSessions(),
      activeSession: this.activeSession ?? undefined,
    };
  }

  async setSessionPinned(
    id: string,
    pinned: boolean,
    wsKey = this.workspaceKey,
  ): Promise<SessionSummary[]> {
    const detail = await this.readSessionFile(id, wsKey);
    if (detail) {
      detail.pinned = pinned || undefined;
      await this.persistSession(detail);
      if (this.activeSession?.id === id && this.activeSession.workspaceKey === wsKey) {
        this.activeSession.pinned = detail.pinned;
      }
    }
    return this.listSessions();
  }

  async setSessionArchived(
    id: string,
    archived: boolean,
    wsKey = this.workspaceKey,
  ): Promise<SessionSummary[]> {
    const detail = await this.readSessionFile(id, wsKey);
    if (detail) {
      detail.archived = archived || undefined;
      if (archived) detail.pinned = undefined;
      await this.persistSession(detail);
      if (this.activeSession?.id === id && this.activeSession.workspaceKey === wsKey) {
        this.activeSession.archived = detail.archived;
        this.activeSession.pinned = detail.pinned;
      }
    }
    return this.listSessions();
  }

  async deleteSession(
    id: string,
    wsKey = this.workspaceKey,
  ): Promise<{
    sessions: SessionSummary[];
    activeSession: SessionDetail;
  }> {
    return this.deleteSessions([{ id, workspaceKey: wsKey }]);
  }

  async deleteSessions(
    items: Array<{ id: string; workspaceKey?: string }>,
  ): Promise<{
    sessions: SessionSummary[];
    activeSession: SessionDetail;
  }> {
    if (items.length === 0) {
      return this.loadOrCreateActiveSession();
    }
    await this.searchIndex.ensureLoaded();
    const byWs = new Map<string, Set<string>>();
    for (const item of items) {
      const ws = item.workspaceKey ?? this.workspaceKey;
      let set = byWs.get(ws);
      if (!set) {
        set = new Set();
        byWs.set(ws, set);
      }
      set.add(item.id);
    }

    for (const [ws, ids] of byWs.entries()) {
      const remaining = (await this.readWorkspaceIndex(ws)).filter((s) => !ids.has(s.id));
      await this.saveIndex(remaining, ws);
      for (const id of ids) {
        await fs.rm(this.getSessionPath(id, ws), { force: true }).catch(() => {});
        this.searchIndex.removeSession(ws, id);
        if (this.activeSession?.id === id && this.activeSession.workspaceKey === ws) {
          this.activeSession = null;
        }
      }
    }

    return this.loadOrCreateActiveSession();
  }

  getActiveSession(): SessionDetail | null {
    return this.activeSession;
  }

  async rememberModel(next: SessionModel, notice?: string): Promise<ChatMessage | undefined> {
    const session = this.activeSession;
    if (!session) return;
    const from = session.selectedModel;
    if (from?.profileId === next.profileId && from.modelId === next.modelId) return;
    session.selectedModel = next;
    if (!from || !notice) {
      await this.persistSession(session);
      return;
    }
    const message: ChatMessage = {
      id: `model_${crypto.randomUUID()}`, role: 'system', createdAt: Date.now(),
      content: notice, modelSwitch: { from, to: next },
    };
    await this.appendMessage(message);
    return message;
  }

  async appendMessage(message: ChatMessage): Promise<SessionDetail> {
    const session = this.activeSession ?? (await this.createSession());
    session.messages.push(message);
    if (message.role === 'user' && session.title === 'New Chat' && session.messages.find(m => m.role === 'user') === message) {
      session.title = deriveSessionTitle(message.content);
    }
    session.messageCount = session.messages.length;
    session.changedFilesCount = countChangedFiles(session.messages);
    session.updatedAt = Date.now();
    if (!session.gitBranch && this.workspaceRoot) {
      session.gitBranch = await detectGitBranch(this.workspaceRoot);
    }
    await this.persistSession(session);
    return session;
  }

  async updateMessage(messageId: string, updater: (msg: ChatMessage) => void): Promise<void> {
    if (!this.activeSession) {
      return;
    }
    const target = this.activeSession.messages.find((m) => m.id === messageId);
    if (!target) {
      return;
    }
    updater(target);
    this.activeSession.changedFilesCount = countChangedFiles(this.activeSession.messages);
    this.activeSession.updatedAt = Date.now();
    await this.persistSession(this.activeSession);
  }

  async patchFileChangeRecord(record: FileChangeRecord): Promise<boolean> {
    if (!this.activeSession) {
      return false;
    }
    let found = false;
    for (const msg of this.activeSession.messages) {
      if (!msg.fileChanges) continue;
      const idx = msg.fileChanges.findIndex((c) => c.id === record.id);
      if (idx >= 0) {
        msg.fileChanges[idx] = { ...record };
        found = true;
      }
    }
    if (found) {
      this.activeSession.changedFilesCount = countChangedFiles(this.activeSession.messages);
      await this.persistSession(this.activeSession);
    }
    return found;
  }

  async setMemoryExcluded(ids: string[]): Promise<void> {
    if (!this.activeSession) {
      return;
    }
    this.activeSession.memoryExcluded = ids.length > 0 ? Array.from(new Set(ids)) : undefined;
    this.activeSession.updatedAt = Date.now();
    await this.persistSession(this.activeSession);
  }

  /**
   * Ensures the full-text inverted index is hydrated and up-to-date for the requested scope.
   */
  private async hydrateIndex(scope: 'workspace' | 'all'): Promise<void> {
    await this.searchIndex.ensureLoaded();
    const wsKeys = scope === 'all' ? await this.listAllWorkspaceKeys() : [this.workspaceKey];
    for (const wsKey of wsKeys) {
      const summaries = await this.readWorkspaceIndex(wsKey);
      for (const summary of summaries) {
        if (this.searchIndex.hasFresh(summary.workspaceKey, summary.id, summary.updatedAt)) {
          continue;
        }
        const detail = await this.readSessionFile(summary.id, summary.workspaceKey);
        if (detail) {
          this.searchIndex.indexSession(detail, summary);
        }
      }
    }
  }

  /**
   * Millisecond full-text search across session titles, message bodies, error stacks, file paths,
   * and code snippets with highlighted match ranges (REQ-14).
   */
  async fullTextSearch(
    query: string,
    opts: { scope?: 'workspace' | 'all'; includeArchived?: boolean; excludeId?: string; limit?: number } = {},
  ): Promise<SessionSearchResult[]> {
    const scope = opts.scope ?? 'workspace';
    await this.hydrateIndex(scope);
    return this.searchIndex.search(query, {
      workspaceKey: scope === 'workspace' ? this.workspaceKey : undefined,
      includeArchived: opts.includeArchived ?? false,
      excludeId: opts.excludeId,
      limit: opts.limit ?? 25,
    });
  }

  /**
   * Cross-session recall API used by REQ-13 `RecallSessions` tool — powered by the unified index.
   */
  async searchSessions(
    query: string,
    opts: { limit?: number; excludeId?: string } = {},
  ): Promise<Array<{ sessionId: string; title: string; updatedAt: number; score: number; snippets: string[] }>> {
    const hits = await this.fullTextSearch(query, {
      scope: 'workspace',
      includeArchived: true,
      excludeId: opts.excludeId,
      limit: Math.max(1, Math.min(10, opts.limit ?? 5)),
    });
    return hits.map((h) => ({
      sessionId: h.session.id,
      title: h.session.title,
      updatedAt: h.session.updatedAt,
      score: h.score,
      snippets: h.snippets.map((s) => {
        const prefix = s.role === 'user' ? 'User' : s.role === 'assistant' ? 'Assistant' : 'Tool';
        return `${prefix}: ${s.text}`;
      }),
    }));
  }

  async bindSdkSessionId(sdkSessionId: string): Promise<void> {
    if (!this.activeSession) {
      return;
    }
    if (this.activeSession.sdkSessionId === sdkSessionId) {
      return;
    }
    this.activeSession.sdkSessionId = sdkSessionId;
    this.activeSession.updatedAt = Date.now();
    await this.persistSession(this.activeSession);
  }

  async saveAgentMessages(agentMessages: unknown[]): Promise<void> {
    if (!this.activeSession) {
      return;
    }
    this.activeSession.agentMessages = agentMessages;
    this.activeSession.updatedAt = Date.now();
    await this.persistSession(this.activeSession);
  }

  async saveActivePlan(plan: TaskPlanState): Promise<void> {
    if (!this.activeSession) {
      return;
    }
    this.activeSession.activePlan = plan;
    this.activeSession.updatedAt = Date.now();
    await this.persistSession(this.activeSession);
  }

  /**
   * Forks a session — either the whole conversation or precisely up to `upToMessageId` (REQ-14).
   * Synchronously slices both UI `messages` and Pi Agent `agentMessages` without mutating the source.
   */
  async forkSession(
    sourceId?: string,
    upToMessageId?: string,
    sourceWorkspaceKey?: string,
  ): Promise<{
    sessions: SessionSummary[];
    activeSession: SessionDetail;
  }> {
    const source = sourceId
      ? await this.readSessionFile(sourceId, sourceWorkspaceKey ?? this.workspaceKey)
      : this.activeSession;
    if (!source) {
      const created = await this.createSession();
      return { sessions: await this.listSessions(), activeSession: created };
    }

    let slicedMessages: ChatMessage[];
    let slicedAgentMessages: unknown[] | undefined;
    let turnSuffix = 'Fork';

    if (upToMessageId) {
      const idx = source.messages.findIndex((m) => m.id === upToMessageId);
      if (idx >= 0) {
        slicedMessages = JSON.parse(JSON.stringify(source.messages.slice(0, idx + 1))) as ChatMessage[];
        slicedAgentMessages = sliceAgentMessagesForTurn(source.messages, source.agentMessages, idx);
        const turnNum = slicedMessages.filter((m) => m.role === 'user').length;
        if (turnNum > 0) {
          turnSuffix = `Fork #${turnNum}`;
        }
      } else {
        slicedMessages = JSON.parse(JSON.stringify(source.messages)) as ChatMessage[];
        slicedAgentMessages = source.agentMessages
          ? JSON.parse(JSON.stringify(source.agentMessages))
          : undefined;
      }
    } else {
      slicedMessages = JSON.parse(JSON.stringify(source.messages)) as ChatMessage[];
      slicedAgentMessages = source.agentMessages
        ? JSON.parse(JSON.stringify(source.agentMessages))
        : undefined;
    }

    const now = Date.now();
    const gitBranch = (await detectGitBranch(this.workspaceRoot)) ?? source.gitBranch;
    const forked: SessionDetail = {
      id: `sess_${crypto.randomUUID().slice(0, 12)}`,
      title: `${source.title} (${turnSuffix})`,
      workspaceKey: this.workspaceKey,
      workspaceName: this.workspaceName ?? source.workspaceName,
      workspaceRoot: this.workspaceRoot ?? source.workspaceRoot,
      gitBranch,
      changedFilesCount: countChangedFiles(slicedMessages),
      createdAt: now,
      updatedAt: now,
      messageCount: slicedMessages.length,
      parentSessionId: source.id,
      messages: slicedMessages,
      selectedModel: upToMessageId
        ? source.messages.slice(slicedMessages.length).find(m => m.modelSwitch)?.modelSwitch?.from ?? source.selectedModel
        : source.selectedModel,
      agentMessages: slicedAgentMessages,
      memoryExcluded: source.memoryExcluded ? [...source.memoryExcluded] : undefined,
    };
    this.activeSession = forked;
    await this.persistSession(forked);
    return {
      sessions: await this.listSessions(),
      activeSession: forked,
    };
  }

  async exportSession(
    id: string,
    format: 'markdown' | 'json',
    wsKey = this.workspaceKey,
  ): Promise<{ filename: string; content: string } | null> {
    const detail = await this.readSessionFile(id, wsKey);
    if (!detail) return null;
    const slug = (detail.title || detail.id)
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || detail.id;
    if (format === 'json') {
      return {
        filename: `${slug}.json`,
        content: JSON.stringify(detail, null, 2),
      };
    }
    return {
      filename: `${slug}.md`,
      content: formatSessionAsMarkdown(detail),
    };
  }

  async flushSearchIndex(): Promise<void> {
    await this.searchIndex.flush();
  }

  async persistSession(detail: SessionDetail): Promise<void> {
    const wsKey = detail.workspaceKey || this.workspaceKey;
    await this.ensureDir(wsKey);
    const changedFilesCount = countChangedFiles(detail.messages);
    detail.changedFilesCount = changedFilesCount;
    detail.messageCount = detail.messages.length;
    if (!detail.workspaceName && wsKey === this.workspaceKey && this.workspaceName) {
      detail.workspaceName = this.workspaceName;
    }
    if (!detail.workspaceRoot && wsKey === this.workspaceKey && this.workspaceRoot) {
      detail.workspaceRoot = this.workspaceRoot;
    }

    await fs.writeFile(this.getSessionPath(detail.id, wsKey), JSON.stringify(detail, null, 2), 'utf8');

    const sessions = await this.readWorkspaceIndex(wsKey);
    const summary: SessionSummary = {
      id: detail.id,
      sdkSessionId: detail.sdkSessionId,
      title: detail.title,
      workspaceKey: wsKey,
      workspaceName: detail.workspaceName,
      workspaceRoot: detail.workspaceRoot,
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      messageCount: detail.messages.length,
      parentSessionId: detail.parentSessionId,
      pinned: detail.pinned,
      archived: detail.archived,
      gitBranch: detail.gitBranch,
      changedFilesCount,
    };

    const idx = sessions.findIndex((s) => s.id === detail.id);
    if (idx >= 0) {
      sessions[idx] = summary;
    } else {
      sessions.unshift(summary);
    }
    await this.saveIndex(sessions, wsKey);

    await this.searchIndex.ensureLoaded();
    this.searchIndex.indexSession(detail, summary);
  }
}
