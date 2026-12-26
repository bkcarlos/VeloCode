import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signIn, refreshCredentials } from '../extension/auth/OAuth.js';

const { execFile, pick, enter, filePicker } = vi.hoisted(() => ({
  execFile: vi.fn(), pick: vi.fn(), enter: vi.fn(), filePicker: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFile }));
vi.mock('vscode', () => ({
  env: { language: 'zh-cn' },
  ProgressLocation: { Notification: 1 },
  CancellationTokenSource: class {
    token = {};
    cancel() {}
    dispose() {}
  },
  window: {
    showQuickPick: pick,
    showInputBox: enter,
    showOpenDialog: filePicker,
    withProgress: (_: unknown, fn: Function) =>
      fn(null, { onCancellationRequested: () => ({ dispose() {} }) }),
  },
}));

const project = { projectId: 'selected-project', name: 'Demo', lifecycleState: 'ACTIVE' };
const user = {
  type: 'authorized_user', client_id: 'test-client', client_secret: 'test-secret', refresh_token: 'test-refresh',
};

function mockLogin(listStatus = 200) {
  execFile.mockImplementation((_file, _args, opts, done) => {
    writeFileSync(join(opts.cwd, 'application_default_credentials.json'), JSON.stringify(user));
    done(null);
  });
  const exchange = vi.fn(async (url: string, init: RequestInit) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      expect((init.body as URLSearchParams).get('refresh_token')).toBe(user.refresh_token);
      return Response.json({ access_token: 'test-access', expires_in: 3600 });
    }
    expect(url).toMatch(/^https:\/\/cloudresourcemanager.googleapis.com\/v1\/projects/);
    expect(init.headers).toEqual({ authorization: 'Bearer test-access' });
    return Response.json({ projects: [project, { ...project, lifecycleState: 'DELETE_REQUESTED' }] },
      { status: listStatus });
  });
  vi.stubGlobal('fetch', exchange);
  return exchange;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('Gemini Google account login', () => {
  it('defaults to an isolated gcloud browser login and preserves the selected project across refreshes', async () => {
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', 'unrelated.json');
    vi.stubEnv('CLOUDSDK_CONFIG', 'existing-config');
    const exchange = mockLogin();
    pick.mockImplementation(async items => items[0]);
    const session = await signIn('oauth-gemini');
    expect(session.client?.project_id).toBe('selected-project');
    expect(filePicker).not.toHaveBeenCalled();
    expect(enter).not.toHaveBeenCalled();
    expect(pick.mock.calls[0][0]).toHaveLength(2);
    const [, args, opts] = execFile.mock.calls[0];
    expect(args).toEqual(expect.arrayContaining(['application-default', 'login', '--launch-browser', '--disable-quota-project']));
    expect(opts.env.CLOUDSDK_CONFIG).toBe(opts.cwd);
    expect(opts.cwd).not.toBe('existing-config');
    expect(opts.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(process.env.CLOUDSDK_CONFIG).toBe('existing-config');
    expect(existsSync(opts.cwd)).toBe(false);
    expect((await refreshCredentials('oauth-gemini', session)).client?.project_id).toBe('selected-project');
    expect(exchange).toHaveBeenCalledTimes(3);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('allows manual project ID entry when listing is unavailable', async () => {
    mockLogin(403);
    enter.mockResolvedValue('manual-project');
    const session = await signIn('oauth-gemini');
    expect(session.client?.project_id).toBe('manual-project');
    expect(pick).not.toHaveBeenCalled();
  });

  it('cancels when the project picker is dismissed', async () => {
    mockLogin();
    pick.mockResolvedValue(undefined);
    await expect(signIn('oauth-gemini')).rejects.toThrow('cancelled');
    expect(existsSync(execFile.mock.calls[0][2].cwd)).toBe(false);
  });

  it('reports missing gcloud without opening a file picker or exposing command output', async () => {
    execFile.mockImplementation((_file, _args, _opts, done) => {
      done(Object.assign(new Error('private command output'), { code: 'ENOENT' }));
    });
    await expect(signIn('oauth-gemini')).rejects.toThrow(/^Install Google Cloud CLI/);
    expect(filePicker).not.toHaveBeenCalled();
    expect(existsSync(execFile.mock.calls[0][2].cwd)).toBe(false);
  });
});
