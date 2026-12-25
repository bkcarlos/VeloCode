import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
  ChatMessage,
  FileChangeRecord,
  SessionDetail,
  SessionSummary,
  TaskPlanState,
} from '../../shared/types.js';

export function computeWorkspaceKey(workspaceRoot?: string): string {
  if (!workspaceRoot) {
    return 'global';
  }
  const normalized = path.resolve(workspaceRoot);
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export class SessionManager {
  private readonly baseDir: string;
  private workspaceKey: string;
  private activeSession: SessionDetail | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    workspaceRoot?: string,
  ) {
    this.baseDir = path.join(context.globalStorageUri.fsPath, 'sessions');
    this.workspaceKey = computeWorkspaceKey(workspaceRoot);
  }

  setWorkspaceRoot(workspaceRoot?: string): void {
    this.workspaceKey = computeWorkspaceKey(workspaceRoot);
  }

  getWorkspaceKey(): string {
    return this.workspaceKey;
  }

  private getWorkspaceDir(): string {
    return path.join(this.baseDir, this.workspaceKey);
  }

  private getIndexPath(): string {
    return path.join(this.getWorkspaceDir(), 'index.json');
  }

  private getSessionPath(sessionId: string): string {
    return path.join(this.getWorkspaceDir(), `${sessionId}.json`);
  }

  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.getWorkspaceDir(), { recursive: true });
  }

  async listSessions(): Promise<SessionSummary[]> {
    try {
      const raw = await fs.readFile(this.getIndexPath(), 'utf8');
      const parsed = JSON.parse(raw) as SessionSummary[];
      return parsed.sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    }
  }

  private async saveIndex(sessions: SessionSummary[]): Promise<void> {
    await this.ensureDir();
    await fs.writeFile(this.getIndexPath(), JSON.stringify(sessions, null, 2), 'utf8');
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
      const loaded = await this.loadSession(sessions[0].id);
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
    const detail: SessionDetail = {
      id: `sess_${crypto.randomUUID().slice(0, 12)}`,
      title,
      workspaceKey: this.workspaceKey,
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

  async loadSession(id: string): Promise<SessionDetail | null> {
    try {
      const raw = await fs.readFile(this.getSessionPath(id), 'utf8');
      const detail = JSON.parse(raw) as SessionDetail;
      // Clear stale streaming spinners left over if VS Code reloaded mid-turn
      for (const msg of detail.messages) {
        if (msg.isStreaming) {
          msg.isStreaming = false;
        }
      }
      this.activeSession = detail;
      return detail;
    } catch {
      return null;
    }
  }

  async selectSession(id: string): Promise<SessionDetail> {
    const loaded = await this.loadSession(id);
    if (!loaded) {
      return this.createSession();
    }
    this.activeSession = loaded;
    return loaded;
  }

  async deleteSession(id: string): Promise<{
    sessions: SessionSummary[];
    activeSession: SessionDetail;
  }> {
    const sessions = (await this.listSessions()).filter((s) => s.id !== id);
    await this.saveIndex(sessions);
    await fs.rm(this.getSessionPath(id), { force: true }).catch(() => {});

    if (this.activeSession?.id === id) {
      this.activeSession = null;
    }
    return this.loadOrCreateActiveSession();
  }

  getActiveSession(): SessionDetail | null {
    return this.activeSession;
  }

  async appendMessage(message: ChatMessage): Promise<SessionDetail> {
    const session = this.activeSession ?? (await this.createSession());
    session.messages.push(message);
    if (session.messages.length === 1 && message.role === 'user' && session.title === 'New Chat') {
      session.title = message.content.trim().replace(/\s+/g, ' ').slice(0, 48) || 'New Chat';
    }
    session.messageCount = session.messages.length;
    session.updatedAt = Date.now();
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
    this.activeSession.updatedAt = Date.now();
    await this.persistSession(this.activeSession);
  }

  /**
   * Replaces a persisted FileChangeRecord (matched by id) in the active session, e.g. after
   * an in-chat Accept/Reject or when the file turns `Outdated`. Returns true when updated.
   */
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
   * Lightweight keyword search across past sessions of this workspace (REQ-13 cross-session recall).
   * Reads session files directly (does not change the active session).
   */
  async searchSessions(
    query: string,
    opts: { limit?: number; excludeId?: string } = {},
  ): Promise<Array<{ sessionId: string; title: string; updatedAt: number; score: number; snippets: string[] }>> {
    const terms = Array.from(
      new Set(
        query
          .toLowerCase()
          .split(/[\s,;，；、]+/)
          .map((t) => t.trim())
          .filter((t) => t.length >= 2),
      ),
    );
    if (terms.length === 0) return [];
    const limit = Math.max(1, Math.min(10, opts.limit ?? 5));
    const sessions = (await this.listSessions()).filter((s) => s.id !== opts.excludeId).slice(0, 300);
    const results: Array<{ sessionId: string; title: string; updatedAt: number; score: number; snippets: string[] }> = [];

    for (const summary of sessions) {
      let detail: SessionDetail;
      try {
        detail = JSON.parse(await fs.readFile(this.getSessionPath(summary.id), 'utf8')) as SessionDetail;
      } catch {
        continue;
      }
      let score = 0;
      const snippets: string[] = [];
      const titleLower = detail.title.toLowerCase();
      for (const term of terms) {
        if (titleLower.includes(term)) score += 3;
      }
      for (const msg of detail.messages) {
        if (msg.role === 'system' || !msg.content) continue;
        const lower = msg.content.toLowerCase();
        let hit = -1;
        for (const term of terms) {
          const idx = lower.indexOf(term);
          if (idx >= 0) {
            score += 1;
            if (hit < 0) hit = idx;
          }
        }
        if (hit >= 0 && snippets.length < 3) {
          const start = Math.max(0, hit - 80);
          const end = Math.min(msg.content.length, hit + 160);
          const snippet = msg.content.slice(start, end).replace(/\s+/g, ' ').trim();
          snippets.push(`${msg.role === 'user' ? 'User' : 'Assistant'}: ${start > 0 ? '…' : ''}${snippet}${end < msg.content.length ? '…' : ''}`);
        }
      }
      if (score > 0) {
        results.push({ sessionId: detail.id, title: detail.title, updatedAt: detail.updatedAt, score, snippets });
      }
    }
    return results.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt).slice(0, limit);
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

  async forkSession(sourceId?: string): Promise<{
    sessions: SessionSummary[];
    activeSession: SessionDetail;
  }> {
    const source = sourceId
      ? await this.loadSession(sourceId)
      : this.activeSession;
    if (!source) {
      const created = await this.createSession();
      return { sessions: await this.listSessions(), activeSession: created };
    }
    const now = Date.now();
    const forked: SessionDetail = {
      id: `sess_${crypto.randomUUID().slice(0, 12)}`,
      title: `${source.title} (Fork)`,
      workspaceKey: this.workspaceKey,
      createdAt: now,
      updatedAt: now,
      messageCount: source.messages.length,
      parentSessionId: source.id,
      messages: JSON.parse(JSON.stringify(source.messages)),
      agentMessages: source.agentMessages
        ? JSON.parse(JSON.stringify(source.agentMessages))
        : undefined,
      memoryExcluded: source.memoryExcluded ? [...source.memoryExcluded] : undefined,
    };
    this.activeSession = forked;
    await this.persistSession(forked);
    return {
      sessions: await this.listSessions(),
      activeSession: forked,
    };
  }

  async persistSession(detail: SessionDetail): Promise<void> {
    await this.ensureDir();
    await fs.writeFile(this.getSessionPath(detail.id), JSON.stringify(detail, null, 2), 'utf8');

    const sessions = await this.listSessions();
    const summary: SessionSummary = {
      id: detail.id,
      sdkSessionId: detail.sdkSessionId,
      title: detail.title,
      workspaceKey: detail.workspaceKey,
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      messageCount: detail.messages.length,
      parentSessionId: detail.parentSessionId,
    };

    const idx = sessions.findIndex((s) => s.id === detail.id);
    if (idx >= 0) {
      sessions[idx] = summary;
    } else {
      sessions.unshift(summary);
    }
    await this.saveIndex(sessions);
  }
}
