import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildMacOsSeatbeltProfile,
  wrapCommandWithSandbox,
} from '../extension/agent/CommandSandbox.js';
import {
  extractCommandPrefix,
  isReadOnlyShellCommand,
  PolicyEngine,
} from '../extension/agent/PolicyEngine.js';
import { nextApprovalMode, normalizeApprovalMode, parseApprovalMode } from '../shared/approvalModes.js';
import { runToolHooks } from '../extension/agent/ToolHookRunner.js';

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('REQ-16 Permission Modes (Plan Mode), Persistent Allowlist, Hooks & Sandbox', () => {
  const workspaceRoots = ['/workspace/demo'];

  it('deterministically blocks file writes, mutating shell commands, and mutating MCP tools in Plan Mode', () => {
    const engine = new PolicyEngine({ approvalMode: 'plan' });

    // File mutations are hard-denied in Plan Mode
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
      const res = engine.evaluate(tool, { file_path: '/workspace/demo/src/app.ts' }, workspaceRoots);
      expect(res.decision).toBe('deny');
      expect(res.matchedRule).toBe('plan-mode-readonly');
      expect(res.reason).toContain('Plan Mode');
    }

    // Mutating / redirecting shell commands are denied
    for (const cmd of [
      'echo hi > out.txt',
      'rm temp.log',
      'git commit -m "x"',
      'pnpm test',
      'sed -i "" "s/a/b/" file.ts',
    ]) {
      const res = engine.evaluate('Bash', { command: cmd }, workspaceRoots);
      expect(res.decision).toBe('deny');
      expect(res.matchedRule).toBe('plan-mode-readonly');
    }

    // Pure read-only inspection commands & Read/Glob/Grep remain allowed
    expect(isReadOnlyShellCommand('git status && git diff --stat')).toBe(true);
    expect(engine.evaluate('Bash', { command: 'git status && ls -la' }, workspaceRoots).decision).toBe('allow');
    expect(engine.evaluate('Read', { file_path: '/workspace/demo/src/app.ts' }, workspaceRoots).decision).toBe('allow');
    expect(engine.evaluate('Glob', { pattern: '**/*.ts' }, workspaceRoots).decision).toBe('allow');

    // Mutating MCP tools are blocked, read-only MCP tools are allowed
    expect(
      engine.evaluate('mcp__db__drop_table', {}, workspaceRoots, {
        mcp: { server: 'db', tool: 'drop_table', autoApprove: true, readOnly: false },
      }).decision,
    ).toBe('deny');
    expect(
      engine.evaluate('mcp__db__list_tables', {}, workspaceRoots, {
        mcp: { server: 'db', tool: 'list_tables', autoApprove: false, readOnly: true },
      }).decision,
    ).toBe('allow');
  });

  it('distinguishes default mode (read-only silent, edits/mutating commands ask) vs accept-edits', () => {
    const defaultEngine = new PolicyEngine({ approvalMode: 'default' });
    expect(defaultEngine.evaluate('Bash', { command: 'git log -n 5' }, workspaceRoots).decision).toBe('allow');
    const bashAsk = defaultEngine.evaluate('Bash', { command: 'pnpm test src/a.test.ts' }, workspaceRoots);
    expect(bashAsk.decision).toBe('ask');
    expect(bashAsk.suggestedPrefix).toBe('pnpm test');
    expect(defaultEngine.evaluate('Edit', { file_path: '/workspace/demo/a.ts' }, workspaceRoots).decision).toBe('ask');

    const acceptEngine = new PolicyEngine({ approvalMode: 'accept-edits' });
    expect(acceptEngine.evaluate('Edit', { file_path: '/workspace/demo/a.ts' }, workspaceRoots).decision).toBe('allow');
    expect(acceptEngine.getCanonicalMode()).toBe('acceptEdits');
    for (const command of ['pnpm test', 'touch ../file', 'mkdir src && pnpm test']) {
      expect(acceptEngine.evaluate('Bash', { command }, workspaceRoots).decision).toBe('ask');
    }
    expect(acceptEngine.evaluate('Bash', { command: 'mkdir -p src/lib' }, workspaceRoots).decision).toBe('allow');
    expect(acceptEngine.evaluate('Bash', { command: 'touch a', cwd: '/tmp' }, workspaceRoots).decision).toBe('ask');
  });

  it.each(['strict', 'strict-confirm'])('falls back to default for removed mode %s', mode => {
    expect(parseApprovalMode(mode)).toBeUndefined();
    expect(normalizeApprovalMode(mode)).toBe('default');
  });

  it('cycles interactive modes without enabling bypass or dontAsk', () => {
    expect(new PolicyEngine().getCanonicalMode()).toBe('default');
    expect(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'].map(nextApprovalMode))
      .toEqual(['acceptEdits', 'plan', 'auto', 'default', 'default']);
    expect(parseApprovalMode('manual')).toBe('default');
    expect(parseApprovalMode('dontask')).toBe('dontAsk');
    expect(parseApprovalMode('unknown')).toBeUndefined();
  });

  it.each(['dontAsk', 'auto'] as const)('%s honors approved commands and routes unapproved operations by mode', approvalMode => {
    const engine = new PolicyEngine({ approvalMode, allowedCommandPrefixes: ['pnpm test'] });
    expect(engine.evaluate('Bash', { command: 'pnpm test' }, workspaceRoots).decision).toBe('allow');
    const expected = approvalMode === 'auto' ? 'ask' : 'deny';
    expect(engine.evaluate('Bash', { command: 'pnpm build' }, workspaceRoots).decision).toBe(expected);
    expect(engine.evaluate('Read', { file_path: '/outside/a' }, workspaceRoots).decision).toBe(expected);
    expect(engine.evaluate('Edit', { file_path: 'a.ts' }, workspaceRoots).decision).toBe(expected);
    expect(engine.evaluate('MultiEdit', { files: [{ file_path: 'a' }, { file_path: '.env' }] }, workspaceRoots).decision).toBe(expected);
    expect(engine.evaluate('Write', {}, workspaceRoots).decision).toBe('deny');
  });

  it('requires explicit session bypass and preserves high-risk checks', () => {
    const engine = new PolicyEngine({ approvalMode: 'bypassPermissions' });
    expect(engine.getCanonicalMode()).toBe('default');
    engine.updateConfig({ approvalMode: 'plan' });
    engine.enableSessionBypass();
    expect(engine.evaluate('Bash', { command: 'pnpm test' }, workspaceRoots).decision).toBe('allow');
    expect(engine.evaluate('Bash', { command: 'rm -rf /' }, workspaceRoots).decision).toBe('deny');
    expect(engine.evaluate('Write', { file_path: '.env' }, workspaceRoots).decision).toBe('ask');
    engine.clearSessionApprovals();
    expect(engine.getCanonicalMode()).toBe('plan');
  });

  it('persists allowed command prefixes across sessions without bypassing hard-deny or Plan Mode', () => {
    expect(extractCommandPrefix('pnpm test src/a.test.ts')).toBe('pnpm test');
    expect(extractCommandPrefix('npm run build -- --watch')).toBe('npm run build');

    const engine1 = new PolicyEngine({ approvalMode: 'default' });
    expect(engine1.evaluate('Bash', { command: 'pnpm test src/a.test.ts' }, workspaceRoots).decision).toBe('ask');

    const savedConfig = engine1.allowCommandPrefixPermanently('pnpm test');

    // Simulate VS Code restart / new session with saved config
    const engine2 = new PolicyEngine(savedConfig);
    expect(engine2.evaluate('Bash', { command: 'pnpm test src/other.test.ts' }, workspaceRoots).decision).toBe('allow');

    // Chained command cannot piggyback on allowlisted prefix
    expect(
      engine2.evaluate('Bash', { command: 'pnpm test && rm -rf ./build' }, workspaceRoots).decision,
    ).toBe('ask');

    // Plan Mode still blocks even allowlisted commands
    engine2.updateConfig({ approvalMode: 'plan' });
    expect(engine2.evaluate('Bash', { command: 'pnpm test' }, workspaceRoots).decision).toBe('deny');

    // Hard deny rules can never be bypassed by prefix allowlist
    engine2.updateConfig({ approvalMode: 'default', allowedCommandPrefixes: ['rm'] });
    expect(engine2.evaluate('Bash', { command: 'rm -rf /' }, workspaceRoots).decision).toBe('deny');
  });

  it('executes beforeToolCall blocking hooks and afterToolCall advisory hooks (including .velo/hooks.json)', async () => {
    const cwd = await makeTempDir('vc-hooks-');
    await fs.mkdir(path.join(cwd, '.velo'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, '.velo', 'hooks.json'),
      JSON.stringify({
        hooks: [
          {
            id: 'block-secret-write',
            event: 'beforeToolCall',
            toolMatcher: 'Write|Edit',
            command: 'echo "blocked by workspace hook: $VELOCODE_TOOL_NAME" >&2; exit 2',
            enabled: true,
          },
          {
            id: 'post-edit-check',
            event: 'afterToolCall',
            toolMatcher: 'Edit',
            command: 'echo "lint ok for $VELOCODE_TOOL_PATH"',
            enabled: true,
          },
        ],
      }),
      'utf8',
    );

    const blocked = await runToolHooks('beforeToolCall', 'Edit', { file_path: 'src/a.ts' }, cwd);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain('blocked by workspace hook: Edit');

    // Non-matching tool is not blocked
    const allowed = await runToolHooks('beforeToolCall', 'Read', { file_path: 'src/a.ts' }, cwd);
    expect(allowed.blocked).toBe(false);

    // afterToolCall collects hook output
    const after = await runToolHooks('afterToolCall', 'Edit', { file_path: 'src/a.ts' }, cwd);
    expect(after.blocked).toBe(false);
    expect(after.notes.some((n) => n.includes('lint ok for src/a.ts'))).toBe(true);
  });

  it('wraps commands with macOS Seatbelt and Linux bwrap when OS sandbox is enabled', () => {
    const macWrapped = wrapCommandWithSandbox(
      '/bin/zsh',
      ['-lc', 'pnpm test'],
      '/workspace/demo',
      { enabled: true, allowNetwork: false },
      'darwin',
      () => true,
    );
    expect(macWrapped.sandboxed).toBe(true);
    expect(macWrapped.backend).toBe('seatbelt');
    expect(macWrapped.command).toBe('/usr/bin/sandbox-exec');
    expect(macWrapped.args[0]).toBe('-p');
    expect(macWrapped.args[1]).toContain('(deny file-write*)');
    expect(macWrapped.args[1]).toContain('(deny network-outbound)');
    expect(buildMacOsSeatbeltProfile('/workspace/demo', true)).not.toContain('(deny network-outbound)');

    const linuxWrapped = wrapCommandWithSandbox(
      '/bin/bash',
      ['-lc', 'pnpm test'],
      '/workspace/demo',
      { enabled: true, allowNetwork: false },
      'linux',
      () => true,
    );
    expect(linuxWrapped.sandboxed).toBe(true);
    expect(linuxWrapped.backend).toBe('bwrap');
    expect(linuxWrapped.command).toBe('bwrap');
    expect(linuxWrapped.args).toContain('--unshare-net');
    expect(linuxWrapped.args).toContain('--ro-bind');

    // Graceful fallback when binary is absent
    const fallback = wrapCommandWithSandbox(
      '/bin/bash',
      ['-lc', 'pnpm test'],
      '/workspace/demo',
      { enabled: true, allowNetwork: true },
      'linux',
      () => false,
    );
    expect(fallback.sandboxed).toBe(false);
    expect(fallback.warning).toContain('bwrap');
  });
});
