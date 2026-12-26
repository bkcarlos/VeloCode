import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CommandSandboxConfig } from '../../shared/types.js';

export interface WrappedSpawnCommand {
  command: string;
  args: string[];
  sandboxed: boolean;
  backend?: 'seatbelt' | 'bwrap';
  warning?: string;
}

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Generates a macOS Seatbelt (`sandbox-exec`) profile that allows general read/exec
 * while restricting filesystem writes strictly to the workspace directory, temp dirs,
 * and standard device nodes. Optionally blocks outbound network access.
 */
export function buildMacOsSeatbeltProfile(
  workspaceRoot: string,
  allowNetwork: boolean,
): string {
  const resolvedRoot = path.resolve(workspaceRoot);
  const realRoot = (() => {
    try {
      return fs.realpathSync(resolvedRoot);
    } catch {
      return resolvedRoot;
    }
  })();
  const tmpDir = os.tmpdir();
  const writePaths = Array.from(
    new Set([resolvedRoot, realRoot, '/tmp', '/private/tmp', '/private/var/tmp', tmpDir]),
  );

  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/zero"))',
    ...writePaths.map(
      (p) => `(allow file-write* (subpath "${escapeSeatbeltString(p)}"))`,
    ),
  ];

  if (!allowNetwork) {
    lines.push('(deny network-outbound)');
  }

  return lines.join('\n');
}

function findExecutableOnPath(name: string): string | null {
  const envPath = process.env.PATH ?? '';
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export function wrapCommandWithSandbox(
  shell: string,
  shellArgs: string[],
  workspaceRoot: string,
  sandbox?: CommandSandboxConfig,
  platformOverride?: NodeJS.Platform,
  binaryChecker?: (bin: string) => boolean,
): WrappedSpawnCommand {
  if (!sandbox?.enabled) {
    return { command: shell, args: shellArgs, sandboxed: false };
  }

  const platform = platformOverride ?? process.platform;
  const hasBinary =
    binaryChecker ??
    ((bin: string) => {
      if (path.isAbsolute(bin)) {
        try {
          fs.accessSync(bin, fs.constants.X_OK);
          return true;
        } catch {
          return false;
        }
      }
      return findExecutableOnPath(bin) !== null;
    });

  if (platform === 'darwin') {
    const seatbeltBin = '/usr/bin/sandbox-exec';
    if (!hasBinary(seatbeltBin)) {
      return {
        command: shell,
        args: shellArgs,
        sandboxed: false,
        warning: 'macOS sandbox-exec not available; running unsandboxed.',
      };
    }
    const profile = buildMacOsSeatbeltProfile(workspaceRoot, sandbox.allowNetwork);
    return {
      command: seatbeltBin,
      args: ['-p', profile, shell, ...shellArgs],
      sandboxed: true,
      backend: 'seatbelt',
    };
  }

  if (platform === 'linux') {
    if (!hasBinary('bwrap')) {
      return {
        command: shell,
        args: shellArgs,
        sandboxed: false,
        warning: 'Linux bubblewrap (bwrap) not found on PATH; running unsandboxed.',
      };
    }
    const resolvedRoot = path.resolve(workspaceRoot);
    const bwrapArgs = [
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--tmpfs',
      '/tmp',
      '--bind',
      resolvedRoot,
      resolvedRoot,
      '--chdir',
      resolvedRoot,
      '--die-with-parent',
    ];
    if (!sandbox.allowNetwork) {
      bwrapArgs.push('--unshare-net');
    }
    bwrapArgs.push('--', shell, ...shellArgs);
    return {
      command: 'bwrap',
      args: bwrapArgs,
      sandboxed: true,
      backend: 'bwrap',
    };
  }

  return {
    command: shell,
    args: shellArgs,
    sandboxed: false,
    warning: `OS-level command sandbox is not supported on ${platform}.`,
  };
}
