import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { lock } from 'proper-lockfile';
import * as vscode from 'vscode';
import { hasPlan, revokeChatGPT, SessionExpired } from './ChatGPT.js';
import { refreshCredentials, type Credentials } from './OAuth.js';

const key = (id: string) => `velocode.secret.oauth-chatgpt.${id}`;

function parse(raw?: string): Credentials | undefined {
  if (!raw) return;
  try {
    const stored = JSON.parse(raw) as Credentials;
    const account = stored.chatgpt;
    // Old Pi/Codex credentials do not grant direct plan usage. Require a new browser sign-in.
    if (account?.clientId && account.subject && account.hostId && Array.isArray(account.scopes)) return stored;
  } catch { /* A new login can replace an unreadable record. */ }
}

function signedOut(session: Credentials): Credentials {
  return {
    access: '', refresh: '', expires: 0,
    chatgpt: { ...session.chatgpt!, idToken: undefined, scopes: [] },
  };
}

export class ChatGPTStore {
  constructor(private readonly context: vscode.ExtensionContext) {}

  // VS Code windows share SecretStorage. Re-read the current rotating token under a process-wide file lock.
  private async exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    const dir = this.context.globalStorageUri.fsPath;
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'chatgpt-' + createHash('sha256').update(id).digest('hex'));
    const release = await lock(file, {
      realpath: false, stale: 30_000, retries: { retries: 55, minTimeout: 100, maxTimeout: 400 },
    });
    try {
      return await action();
    } finally {
      await release();
    }
  }

  async registration(id: string) {
    const hostId = await this.exclusive('host', async () => {
      const file = join(this.context.globalStorageUri.fsPath, 'chatgpt-host-id');
      try {
        return await readFile(file, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        const value = 'urn:uuid:' + randomUUID();
        await writeFile(file, value, { flag: 'wx', mode: 0o600 });
        return value;
      }
    });
    const previous = parse(await this.context.secrets.get(key(id)))?.chatgpt;
    return { hostId, previous };
  }

  async status(id: string) {
    const stored = parse(await this.context.secrets.get(key(id)));
    const account = stored?.chatgpt;
    const signedIn = Boolean(account?.idToken);
    return {
      signedIn,
      planEnabled: signedIn && hasPlan(account) && Boolean(stored?.access && stored.refresh),
      accountLabel: account ? `${account.email || 'ChatGPT'} · ${id.slice(-6)}` : undefined,
    };
  }

  async save(id: string, session: Credentials): Promise<void> {
    await this.exclusive(id, async () => {
      const existing = parse(await this.context.secrets.get(key(id)))?.chatgpt;
      if (existing && existing.clientId !== session.chatgpt?.clientId) throw new Error('ChatGPT registration changed.');
      await this.context.secrets.store(key(id), JSON.stringify(session));
    });
    if (!hasPlan(session.chatgpt) || this.context.globalState.get('velocode.planWelcome')) return;
    await this.context.globalState.update('velocode.planWelcome', true);
    const zh = vscode.env.language.startsWith('zh');
    void vscode.window.showInformationMessage(
      zh ? '正在使用你的 ChatGPT 订阅' : 'You’re using your ChatGPT plan',
      { modal: true, detail: zh ? '此配置的 AI 请求将使用订阅额度。你可以在 ChatGPT 设置中查看用量并管理限额。'
        : 'Eligible requests use your ChatGPT plan. Manage app usage and limits in ChatGPT settings.' },
      zh ? '知道了' : 'Got it',
    );
  }

  async credentials(id: string): Promise<Credentials | undefined> {
    const current = parse(await this.context.secrets.get(key(id)));
    if (!current?.chatgpt?.idToken) return;
    if (!hasPlan(current.chatgpt)) throw new Error('Enable ChatGPT plan usage in Settings before sending requests.');
    if (current.expires > Date.now() + 60_000) return current;
    return this.exclusive(id, async () => {
      const latest = parse(await this.context.secrets.get(key(id)));
      if (!latest?.chatgpt?.idToken || !hasPlan(latest.chatgpt)) return;
      if (latest.expires > Date.now() + 60_000) return latest;
      try {
        const updated = await refreshCredentials('oauth-chatgpt', latest);
        await this.context.secrets.store(key(id), JSON.stringify(updated));
        if (!hasPlan(updated.chatgpt)) throw new Error('ChatGPT plan access disabled. Authorize plan usage in Settings.');
        return updated;
      } catch (error) {
        if (error instanceof SessionExpired) {
          await this.context.secrets.store(key(id), JSON.stringify(signedOut(latest)));
        }
        throw error;
      }
    });
  }

  async clear(id: string, forget: boolean): Promise<void> {
    await this.exclusive(id, async () => {
      const session = parse(await this.context.secrets.get(key(id)));
      const revoked = !session || await revokeChatGPT(session);
      if (forget || !session) await this.context.secrets.delete(key(id));
      else await this.context.secrets.store(key(id), JSON.stringify(signedOut(session)));
      if (!revoked) {
        void vscode.window.showWarningMessage(vscode.env.language.startsWith('zh')
          ? '已在本机退出，但无法确认远程撤销。可在 ChatGPT 设置中断开连接。'
          : 'Signed out locally. Remote revocation was not confirmed. Disconnect the app in ChatGPT settings.');
      }
    });
  }
}
