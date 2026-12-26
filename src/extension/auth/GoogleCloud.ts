import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';

const run = promisify(execFile);
const loginArgs = [
  'auth', 'application-default', 'login', '--launch-browser', '--disable-quota-project',
  '--scopes=https://www.googleapis.com/auth/cloud-platform', '--quiet',
];

interface UserCredentials {
  client_id: string;
  client_secret: string;
  refresh_token: string;
}

// Give this explicit login its own ADC directory. Never load or replace the user's normal gcloud login.
export async function authorizeGoogleCloud(signal: AbortSignal): Promise<UserCredentials> {
  const dir = await mkdtemp(join(tmpdir(), 'velocode-gcloud-'));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, CLOUDSDK_CONFIG: dir };
    delete env.GOOGLE_APPLICATION_CREDENTIALS;
    delete env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE;
    delete env.CLOUDSDK_AUTH_LOGIN_CONFIG_FILE;
    delete env.CLOUDSDK_ACTIVE_CONFIG_NAME;
    const opts = { cwd: dir, env, signal, windowsHide: true };
    try {
      if (process.platform === 'win32') {
        // The Cloud SDK launcher on Windows is a .cmd file. Only constant arguments go to cmd.
        await run('cmd.exe', ['/d', '/c', 'gcloud.cmd', ...loginArgs], opts);
      } else {
        await run('gcloud', loginArgs, opts);
      }
    } catch (error) {
      signal.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('Install Google Cloud CLI (gcloud) and restart VS Code, or use a desktop client JSON.');
      }
      // Do not propagate subprocess output or authorization URLs to the webview.
      throw new Error('Google sign-in failed. Check that gcloud is installed and browser login is available.');
    }

    signal.throwIfAborted();
    try {
      const adc = JSON.parse(await readFile(join(dir, 'application_default_credentials.json'), 'utf8'));
      const { type, client_id, client_secret, refresh_token } = adc;
      if (type !== 'authorized_user' ||
          ![client_id, client_secret, refresh_token].every(value => typeof value === 'string' && value.trim())) {
        throw new Error();
      }
      return { client_id, client_secret, refresh_token };
    } catch {
      throw new Error('Google Cloud CLI did not return user credentials. Please sign in again.');
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function chooseQuotaProject(access: string, signal: AbortSignal): Promise<string> {
  const zh = vscode.env.language.startsWith('zh');
  const title = zh ? '选择 Gemini API 配额和计费项目' : 'Choose the Gemini API quota and billing project';
  const projects: vscode.QuickPickItem[] = [];
  try {
    const response = await fetch('https://cloudresourcemanager.googleapis.com/v1/projects?pageSize=100', {
      headers: { authorization: `Bearer ${access}` },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    });
    if (response.ok) {
      const data = await response.json() as {
        projects?: { projectId: string; name: string; lifecycleState: string }[];
      };
      for (const project of data.projects ?? []) {
        if (project.lifecycleState === 'ACTIVE' && project.projectId) {
          projects.push({ label: project.projectId, description: project.name });
        }
      }
    }
  } catch {
    // Accounts without project listing access can still supply an authorized project ID.
  }
  signal.throwIfAborted();
  const source = new vscode.CancellationTokenSource();
  const cancel = () => source.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (projects.length) {
      const manual = { label: zh ? '手动输入其他项目 ID…' : 'Enter another project ID…' };
      const chosen = await vscode.window.showQuickPick([...projects, manual], {
        title, matchOnDescription: true, ignoreFocusOut: true,
      }, source.token);
      if (!chosen) throw new Error('Sign-in cancelled.');
      if (chosen !== manual) return chosen.label;
    }
    const project = await vscode.window.showInputBox({
      title, ignoreFocusOut: true, placeHolder: 'my-google-cloud-project',
      prompt: zh ? '输入已启用 Generative Language API 的 Google Cloud 项目 ID'
        : 'Enter a Google Cloud project ID with the Generative Language API enabled',
      validateInput: text => /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(text.trim())
        ? undefined : zh ? '请输入有效的项目 ID' : 'Enter a valid project ID',
    }, source.token);
    if (!project?.trim()) throw new Error('Sign-in cancelled.');
    return project.trim();
  } finally {
    signal.removeEventListener('abort', cancel);
    source.dispose();
  }
}
