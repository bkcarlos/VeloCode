import * as path from 'node:path';
import { normalizeApprovalMode } from '../../shared/approvalModes.js';
export { normalizeApprovalMode } from '../../shared/approvalModes.js';
import {
  BUILTIN_ASK_SHELL_RULES,
  BUILTIN_DENY_SHELL_RULES,
  DEFAULT_SECURITY_POLICY,
} from '../../shared/defaults.js';
import type {
  CanonicalApprovalMode,
  SecurityPolicyConfig,
} from '../../shared/types.js';

export type PolicyDecision = 'allow' | 'ask' | 'deny';

export interface PolicyContext {
  /** Approval metadata for bridged MCP tools (REQ-15) */
  mcp?: { server: string; tool: string; autoApprove: boolean; readOnly: boolean };
}

export interface PolicyEvaluation {
  decision: PolicyDecision;
  reason: string;
  riskLevel: 'low' | 'medium' | 'high';
  matchedRule?: string;
  /** Suggested command prefix for persistent allowlist ("Always allow `pnpm test`") */
  suggestedPrefix?: string;
}

const FILE_MUTATING_TOOLS = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
]);

const PRIVATE_KEY_READ_PATTERNS = [
  '**/*.pem',
  '**/*.key',
  '**/*id_rsa*',
  '**/*id_ed25519*',
];

/**
 * Extracts a safe reusable command prefix for the persistent allowlist
 * (e.g. `"pnpm test src/foo.test.ts"` -> `"pnpm test"`, `"git status -s"` -> `"git status"`).
 */
export function extractCommandPrefix(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  // Strip leading env assignments like `NODE_ENV=test pnpm test`
  const tokens = trimmed
    .split(/\s+/)
    .filter((t) => t.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
  if (tokens.length === 0) return undefined;
  const first = tokens[0].replace(/^['"]|['"]$/g, '');
  if (!first || /[;&|<>`$()]/.test(first)) return undefined;

  const twoTokenCmds = new Set([
    'npm',
    'pnpm',
    'yarn',
    'bun',
    'npx',
    'git',
    'cargo',
    'go',
    'python',
    'python3',
    'uv',
    'pip',
    'pip3',
    'docker',
    'kubectl',
    'terraform',
    'make',
    'gradle',
    'mvn',
    'dotnet',
    'deno',
    'brew',
  ]);
  const second = tokens[1]?.replace(/^['"]|['"]$/g, '');
  if (
    second &&
    twoTokenCmds.has(first) &&
    !second.startsWith('-') &&
    !/[;&|<>`$()/\\]/.test(second)
  ) {
    // Include 3rd token for `npm run <script>` / `pnpm run <script>`
    const third = tokens[2]?.replace(/^['"]|['"]$/g, '');
    if (
      (first === 'npm' || first === 'pnpm' || first === 'yarn' || first === 'bun') &&
      second === 'run' &&
      third &&
      !third.startsWith('-') &&
      !/[;&|<>`$()/\\]/.test(third)
    ) {
      return `${first} ${second} ${third}`;
    }
    return `${first} ${second}`;
  }
  return first;
}

const READ_ONLY_SINGLE_COMMANDS = new Set([
  'ls',
  'll',
  'pwd',
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'wc',
  'stat',
  'file',
  'which',
  'whereis',
  'type',
  'dirname',
  'basename',
  'realpath',
  'readlink',
  'tree',
  'du',
  'df',
  'uname',
  'whoami',
  'id',
  'date',
  'env',
  'printenv',
  'echo',
  'printf',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'fd',
  'jq',
  'yq',
  'diff',
  'cmp',
  'md5',
  'shasum',
  'sha256sum',
  'ps',
  'uptime',
  'lsof',
  'true',
  'false',
  'test',
  '[',
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'tag',
  'rev-parse',
  'describe',
  'blame',
  'shortlog',
  'ls-files',
  'ls-tree',
  'cat-file',
  'grep',
  'remote',
  'reflog',
  'stash',
]);

/**
 * Conservatively determines whether a shell command is strictly read-only.
 * Used in `plan` mode (blocks anything not read-only) and `default` mode (auto-allows read-only).
 */
export function isReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return true;

  // Reject redirections, command substitution, backgrounding, or subshell writes
  if (/(^|[^0-9])>>?|<<|\$\(|`|;\s*rm\b|\btee\b|\bxargs\b/i.test(trimmed)) {
    return false;
  }

  // Split chained segments (`&&`, `||`, `|`, `;`) and require EVERY segment to be read-only
  const segments = trimmed.split(/\s*(?:&&|\|\||\||;)\s*/).filter(Boolean);
  if (segments.length === 0) return false;

  for (const seg of segments) {
    const tokens = seg
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
    if (tokens.length === 0) continue;
    const bin = path.posix.basename(tokens[0].replace(/^['"]|['"]$/g, ''));

    if (READ_ONLY_SINGLE_COMMANDS.has(bin)) {
      continue;
    }

    if (bin === 'find') {
      // Allow find only when it doesn't invoke -delete / -exec / -ok / -fls
      if (/\s-(delete|exec|execdir|ok|okdir|fprint|fls)\b/.test(seg)) return false;
      continue;
    }

    if (bin === 'sed') {
      // Allow sed without in-place editing (-i)
      if (/\s-i(\b|\S)/.test(seg)) return false;
      continue;
    }

    if (bin === 'sort' || bin === 'uniq' || bin === 'cut' || bin === 'tr' || bin === 'awk') {
      if (bin === 'sort' && /\s(-o|--output)\b/.test(seg)) return false;
      continue;
    }

    if (bin === 'git') {
      // Skip global git flags like -C <dir>, --no-pager, -c k=v
      let subIdx = 1;
      while (subIdx < tokens.length && tokens[subIdx].startsWith('-')) {
        if (tokens[subIdx] === '-C' || tokens[subIdx] === '-c' || tokens[subIdx] === '--git-dir') {
          subIdx += 2;
        } else {
          subIdx += 1;
        }
      }
      const sub = tokens[subIdx];
      if (!sub || !READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false;
      if (sub === 'branch' && /\s(-[dDmM]|--delete|--move|--copy)\b/.test(seg)) return false;
      if (sub === 'tag' && /\s(-[dDa]|--delete)\b/.test(seg)) return false;
      if (sub === 'remote' && /\s(add|remove|rm|rename|set-url)\b/.test(seg)) return false;
      if (sub === 'stash' && !/\bstash\s+(list|show)\b/.test(seg)) return false;
      continue;
    }

    if (
      (bin === 'node' || bin === 'python' || bin === 'python3' || bin === 'npm' || bin === 'pnpm' || bin === 'tsc') &&
      tokens.length === 2 &&
      (tokens[1] === '-v' || tokens[1] === '--version' || tokens[1] === '--noEmit')
    ) {
      continue;
    }

    return false;
  }

  return true;
}

export function matchesAllowedCommandPrefix(command: string, prefixes: string[]): string | undefined {
  const normalized = command.trim().replace(/\s+/g, ' ');
  if (!normalized) return undefined;
  // Never let a chained command (`pnpm test && rm -rf /foo`) match a prefix of just the first segment
  if (/[;&|<>`$]/.test(normalized)) {
    return undefined;
  }
  for (const rawPrefix of prefixes) {
    const prefix = rawPrefix.trim().replace(/\s+/g, ' ');
    if (!prefix) continue;
    if (normalized === prefix || normalized.startsWith(`${prefix} `)) {
      return prefix;
    }
  }
  return undefined;
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').trim();
  let regexStr = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        regexStr += '(?:.*/)?';
        i += 3;
      } else {
        regexStr += '.*';
        i += 2;
      }
    } else if (ch === '*') {
      regexStr += '[^/]*';
      i += 1;
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

export function matchesAnyGlob(filePath: string, patterns: string[]): string | undefined {
  const normalizedPath = filePath.replace(/\\/g, '/');
  const baseName = path.posix.basename(normalizedPath);
  for (const pattern of patterns) {
    if (!pattern.trim()) {
      continue;
    }
    const regex = globToRegExp(pattern);
    if (regex.test(normalizedPath) || regex.test(baseName)) {
      return pattern;
    }
  }
  return undefined;
}

export function isPathInsideWorkspace(targetPath: string, workspaceRoots: string[]): boolean {
  if (workspaceRoots.length === 0) {
    return true;
  }
  const resolvedTarget = path.resolve(targetPath);
  return workspaceRoots.some((root) => {
    const resolvedRoot = path.resolve(root);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

function compileUserRegex(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

export function extractTargetFilePath(
  _toolName: string,
  input: Record<string, unknown>,
  workspaceRoot?: string,
): string | undefined {
  const raw =
    (typeof input.file_path === 'string' && input.file_path) ||
    (typeof input.notebook_path === 'string' && input.notebook_path) ||
    (typeof input.path === 'string' && input.path) ||
    undefined;

  if (!raw) {
    return undefined;
  }
  if (path.isAbsolute(raw)) {
    return path.resolve(raw);
  }
  if (workspaceRoot) {
    return path.resolve(workspaceRoot, raw);
  }
  return path.resolve(raw);
}

export class PolicyEngine {
  private config: SecurityPolicyConfig;
  private sessionBypass = false;
  private readonly sessionAllowKeys = new Set<string>();

  constructor(initialConfig?: Partial<SecurityPolicyConfig>) {
    this.config = {
      ...DEFAULT_SECURITY_POLICY,
      ...initialConfig,
      approvalMode: normalizeApprovalMode(initialConfig?.approvalMode ?? DEFAULT_SECURITY_POLICY.approvalMode),
      allowedCommandPrefixes: [...(initialConfig?.allowedCommandPrefixes ?? DEFAULT_SECURITY_POLICY.allowedCommandPrefixes ?? [])],
      hooks: [...(initialConfig?.hooks ?? DEFAULT_SECURITY_POLICY.hooks ?? [])],
      sandbox: {
        enabled: initialConfig?.sandbox?.enabled ?? DEFAULT_SECURITY_POLICY.sandbox?.enabled ?? false,
        allowNetwork: initialConfig?.sandbox?.allowNetwork ?? DEFAULT_SECURITY_POLICY.sandbox?.allowNetwork ?? true,
      },
      enableWebTools: initialConfig?.enableWebTools ?? DEFAULT_SECURITY_POLICY.enableWebTools ?? true,
    };
  }

  getCanonicalMode(): CanonicalApprovalMode {
    if (this.sessionBypass) return 'bypassPermissions';
    const mode = normalizeApprovalMode(this.config.approvalMode);
    // Persisted settings must never opt a user into bypass.
    return mode === 'bypassPermissions' ? 'default' : mode;
  }

  getConfig(): SecurityPolicyConfig {
    return {
      approvalMode: this.getCanonicalMode(),
      customDenyPatterns: [...this.config.customDenyPatterns],
      customAskPatterns: [...this.config.customAskPatterns],
      sensitiveFilePatterns: [...this.config.sensitiveFilePatterns],
      allowedCommandPrefixes: [...(this.config.allowedCommandPrefixes ?? [])],
      hooks: [...(this.config.hooks ?? [])],
      sandbox: {
        enabled: Boolean(this.config.sandbox?.enabled),
        allowNetwork: this.config.sandbox?.allowNetwork !== false,
      },
      enableWebTools: this.config.enableWebTools !== false,
    };
  }

  updateConfig(partial: Partial<SecurityPolicyConfig>): SecurityPolicyConfig {
    if (partial.approvalMode !== undefined) this.sessionBypass = false;
    this.config = {
      ...this.config,
      ...partial,
      approvalMode:
        partial.approvalMode !== undefined
          ? normalizeApprovalMode(partial.approvalMode)
          : this.config.approvalMode,
      allowedCommandPrefixes:
        partial.allowedCommandPrefixes !== undefined
          ? Array.from(new Set(partial.allowedCommandPrefixes.map((p) => p.trim()).filter(Boolean)))
          : this.config.allowedCommandPrefixes ?? [],
      hooks: partial.hooks !== undefined ? [...partial.hooks] : this.config.hooks ?? [],
      sandbox:
        partial.sandbox !== undefined
          ? {
              enabled: Boolean(partial.sandbox.enabled),
              allowNetwork: partial.sandbox.allowNetwork !== false,
            }
          : this.config.sandbox,
      enableWebTools:
        partial.enableWebTools !== undefined
          ? Boolean(partial.enableWebTools)
          : this.config.enableWebTools !== false,
    };
    return this.getConfig();
  }

  allowCommandPrefixPermanently(prefix: string): SecurityPolicyConfig {
    const clean = prefix.trim().replace(/\s+/g, ' ');
    if (!clean) return this.getConfig();
    const existing = new Set(this.config.allowedCommandPrefixes ?? []);
    existing.add(clean);
    this.config.allowedCommandPrefixes = Array.from(existing);
    return this.getConfig();
  }

  enableSessionBypass(): SecurityPolicyConfig {
    this.sessionBypass = true;
    return this.getConfig();
  }

  clearSessionApprovals(): void {
    this.sessionBypass = false;
    this.sessionAllowKeys.clear();
  }

  allowForSession(toolName: string, matchedRule?: string): void {
    this.sessionAllowKeys.add(this.makeSessionKey(toolName, matchedRule));
  }

  private makeSessionKey(toolName: string, matchedRule?: string): string {
    return `${toolName}::${matchedRule ?? '*'}`;
  }

  private isSessionAllowed(toolName: string, matchedRule?: string): boolean {
    return (
      this.sessionAllowKeys.has(this.makeSessionKey(toolName, matchedRule)) ||
      this.sessionAllowKeys.has(this.makeSessionKey(toolName, '*'))
    );
  }

  evaluate(
    toolName: string,
    rawInput: unknown,
    workspaceRoots: string[] = [],
    context: PolicyContext = {},
  ): PolicyEvaluation {
    const mode = this.getCanonicalMode();
    const result = this.evaluateRules(toolName, rawInput, workspaceRoots, context, mode);
    if (result.decision !== 'ask') return result;
    if (mode === 'dontAsk' || mode === 'auto') {
      return { ...result, decision: 'deny', reason: `${mode}: approval required and prompts disabled. ${result.reason}` };
    }
    if (mode === 'bypassPermissions' && result.riskLevel !== 'high') {
      return { ...result, decision: 'allow', reason: 'Approved by session bypass' };
    }
    return result;
  }

  private evaluateRules(
    toolName: string,
    rawInput: unknown,
    workspaceRoots: string[],
    context: PolicyContext,
    mode: CanonicalApprovalMode,
  ): PolicyEvaluation {
    const input: Record<string, unknown> =
      rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {};

    // 1. Shell command inspection (hard deny always takes absolute priority)
    if (toolName === 'Bash') {
      const command = typeof input.command === 'string' ? input.command.trim() : '';
      const suggestedPrefix = extractCommandPrefix(command);

      for (const rule of BUILTIN_DENY_SHELL_RULES) {
        const re = new RegExp(rule.pattern, 'i');
        if (re.test(command)) {
          return {
            decision: 'deny',
            reason: `Blocked by security policy (${rule.id}): ${rule.description}`,
            riskLevel: 'high',
            matchedRule: rule.id,
          };
        }
      }

      for (const customPattern of this.config.customDenyPatterns) {
        const re = compileUserRegex(customPattern);
        if (re && re.test(command)) {
          return {
            decision: 'deny',
            reason: `Blocked by custom deny pattern: /${customPattern}/i`,
            riskLevel: 'high',
            matchedRule: `custom-deny:${customPattern}`,
          };
        }
      }

      // REQ-16 Plan Mode: deterministically block any non-read-only shell command
      if (mode === 'plan') {
        if (isReadOnlyShellCommand(command)) {
          return {
            decision: 'allow',
            reason: 'Plan Mode (read-only): inspection command allowed',
            riskLevel: 'low',
          };
        }
        return {
          decision: 'deny',
          reason:
            'Plan Mode (read-only) is active: mutating or unverified shell commands are blocked. Switch to Default or Accept Edits mode to execute changes.',
          riskLevel: 'high',
          matchedRule: 'plan-mode-readonly',
        };
      }

      // Check persistent command prefix allowlist (never bypasses hard-deny or Plan Mode)
      const matchedPrefix = matchesAllowedCommandPrefix(
        command,
        this.config.allowedCommandPrefixes ?? [],
      );
      if (matchedPrefix) {
        return {
          decision: 'allow',
          reason: `Allowed by persistent command allowlist ("${matchedPrefix}")`,
          riskLevel: 'low',
          matchedRule: `allowlist:${matchedPrefix}`,
        };
      }

      for (const rule of BUILTIN_ASK_SHELL_RULES) {
        const re = new RegExp(rule.pattern, 'i');
        if (re.test(command)) {
          if (this.isSessionAllowed(toolName, rule.id)) {
            return {
              decision: 'allow',
              reason: `Allowed for current session (${rule.id})`,
              riskLevel: 'medium',
              matchedRule: rule.id,
            };
          }
          return {
            decision: 'ask',
            reason: `${rule.description}`,
            riskLevel: 'high',
            matchedRule: rule.id,
            suggestedPrefix,
          };
        }
      }

      for (const customPattern of this.config.customAskPatterns) {
        const re = compileUserRegex(customPattern);
        if (re && re.test(command)) {
          const ruleKey = `custom-ask:${customPattern}`;
          if (this.isSessionAllowed(toolName, ruleKey)) {
            return {
              decision: 'allow',
              reason: `Allowed for current session (${ruleKey})`,
              riskLevel: 'medium',
              matchedRule: ruleKey,
            };
          }
          return {
            decision: 'ask',
            reason: `Matched custom confirmation pattern: /${customPattern}/i`,
            riskLevel: 'high',
            matchedRule: ruleKey,
            suggestedPrefix,
          };
        }
      }

      // Only simple, single-target workspace commands qualify as edits.
      if ((mode === 'acceptEdits' || mode === 'auto') && workspaceRoots.length && !input.cwd) {
        const match = /^(?:mkdir(?: -p)?|touch) ([\w][\w.-]*(?:\/[\w][\w.-]*)*)$/.exec(command);
        if (match) {
          const target = path.resolve(workspaceRoots[0], match[1]);
          if (isPathInsideWorkspace(target, workspaceRoots) && !matchesAnyGlob(target, this.config.sensitiveFilePatterns)) {
            return { decision: 'allow', reason: 'Simple workspace file operation', riskLevel: 'low' };
          }
        }
      }

      if (mode !== 'strict') {
        if (isReadOnlyShellCommand(command)) {
          return {
            decision: 'allow',
            reason: 'Read-only inspection command allowed',
            riskLevel: 'low',
          };
        }
        const ruleKey = suggestedPrefix ? `default-bash:${suggestedPrefix}` : 'default-bash';
        if (this.isSessionAllowed(toolName, ruleKey)) {
          return {
            decision: 'allow',
            reason: `Allowed for current session (${ruleKey})`,
            riskLevel: 'medium',
          };
        }
        return {
          decision: 'ask',
          reason: 'Approve shell command execution',
          riskLevel: 'medium',
          matchedRule: ruleKey,
          suggestedPrefix,
        };
      }

      if (this.isSessionAllowed(toolName, 'strict-bash')) {
        return {
          decision: 'allow',
          reason: 'Allowed for current session (strict-bash)',
          riskLevel: 'medium',
        };
      }
      return {
        decision: 'ask',
        reason: 'Strict confirmation mode: approve shell command execution',
        riskLevel: 'medium',
        matchedRule: 'strict-bash',
        suggestedPrefix,
      };
    }

    // 2. File mutating tools inspection
    if (FILE_MUTATING_TOOLS.has(toolName)) {
      // REQ-16 Plan Mode: deterministically deny every file mutation
      if (mode === 'plan') {
        return {
          decision: 'deny',
          reason: `Plan Mode (read-only) is active: ${toolName} is blocked. Produce a plan/checklist and wait for the user to switch to Execute mode.`,
          riskLevel: 'high',
          matchedRule: 'plan-mode-readonly',
        };
      }

      const files = toolName === 'MultiEdit' && Array.isArray(input.files) ? input.files : [input];
      for (const file of files) {
        const targetPath = extractTargetFilePath(toolName, file ?? {}, workspaceRoots[0]);
        if (!targetPath) return { decision: 'deny', reason: 'Missing file path', riskLevel: 'high' };
        const matchedSensitive = matchesAnyGlob(targetPath, this.config.sensitiveFilePatterns);
        if (matchedSensitive) {
          const ruleKey = `sensitive-file:${matchedSensitive}`;
          if (!this.isSessionAllowed(toolName, ruleKey)) {
            return {
              decision: 'ask',
              reason: `Modifying sensitive file matching "${matchedSensitive}"`,
              riskLevel: 'high',
              matchedRule: ruleKey,
            };
          }
        }

        if (!isPathInsideWorkspace(targetPath, workspaceRoots)) {
          const ruleKey = 'outside-workspace-write';
          if (!this.isSessionAllowed(toolName, ruleKey)) {
            return {
              decision: 'ask',
              reason: `Target path is outside the open workspace: ${targetPath}`,
              riskLevel: 'high',
              matchedRule: ruleKey,
            };
          }
        }
      }

      if (mode === 'default' || mode === 'dontAsk') {
        const ruleKey = 'default-file-edit';
        if (!this.isSessionAllowed(toolName, ruleKey)) {
          return {
            decision: 'ask',
            reason: `Default mode: approve ${toolName} file modification`,
            riskLevel: 'medium',
            matchedRule: ruleKey,
          };
        }
      }

      if (mode === 'strict') {
        const ruleKey = 'strict-file-edit';
        if (!this.isSessionAllowed(toolName, ruleKey)) {
          return {
            decision: 'ask',
            reason: `Strict confirmation mode: approve ${toolName} file modification`,
            riskLevel: 'medium',
            matchedRule: ruleKey,
          };
        }
      }

      return {
        decision: 'allow',
        reason: `Routine ${toolName} inside workspace silently approved`,
        riskLevel: 'low',
      };
    }

    // 3. Protect private key reads across all modes
    if (toolName === 'Read') {
      const targetPath = extractTargetFilePath(toolName, input, workspaceRoots[0]);
      if (targetPath) {
        const matchedKey = matchesAnyGlob(targetPath, PRIVATE_KEY_READ_PATTERNS);
        if (matchedKey) {
          const ruleKey = `sensitive-read:${matchedKey}`;
          if (!this.isSessionAllowed(toolName, ruleKey)) {
            return {
              decision: 'ask',
              reason: `Reading private key file matching "${matchedKey}"`,
              riskLevel: 'high',
              matchedRule: ruleKey,
            };
          }
        }
        if (!isPathInsideWorkspace(targetPath, workspaceRoots) && !this.isSessionAllowed(toolName, 'outside-workspace-read')) {
          return { decision: 'ask', reason: `Read outside workspace: ${targetPath}`, riskLevel: 'high', matchedRule: 'outside-workspace-read' };
        }
      }
    }

    // 3b. REQ-17: WebSearch & WebFetch toggle enforcement
    if (toolName === 'WebSearch' || toolName === 'WebFetch') {
      if (this.config.enableWebTools === false) {
        return {
          decision: 'deny',
          reason: `Web tool ${toolName} is disabled in Security Settings. Enable "WebSearch & WebFetch" to allow web access.`,
          riskLevel: 'medium',
          matchedRule: 'web-tools-disabled',
        };
      }
      if (mode !== 'plan' && !this.isSessionAllowed(toolName, 'network')) {
        return { decision: 'ask', reason: `Approve network access for ${toolName}`, riskLevel: 'medium', matchedRule: 'network' };
      }
      return {
        decision: 'allow',
        reason: `Web tool ${toolName} allowed by policy`,
        riskLevel: 'low',
      };
    }

    // 4. MCP tools (REQ-15): read-only or auto-approved tools run silently; Plan Mode blocks mutating MCP tools
    if (toolName.startsWith('mcp__')) {
      const mcp = context.mcp;
      if (mode === 'plan' && mcp && !mcp.readOnly) {
        return {
          decision: 'deny',
          reason: `Plan Mode (read-only) is active: mutating MCP tool "${mcp.tool}" on server "${mcp.server}" is blocked.`,
          riskLevel: 'high',
          matchedRule: 'plan-mode-readonly',
        };
      }
      if (mcp && !mcp.autoApprove && !mcp.readOnly) {
        const ruleKey = `mcp:${mcp.server}:${mcp.tool}`;
        if (!this.isSessionAllowed(toolName, ruleKey)) {
          return {
            decision: 'ask',
            reason: `MCP tool "${mcp.tool}" on server "${mcp.server}" requires confirmation`,
            riskLevel: 'medium',
            matchedRule: ruleKey,
          };
        }
      }
      return {
        decision: 'allow',
        reason: 'MCP tool approved by policy',
        riskLevel: 'low',
      };
    }

    // 5. All other read-only / inspection tools are silently allowed
    return {
      decision: 'allow',
      reason: `Read-only tool ${toolName} silently approved`,
      riskLevel: 'low',
    };
  }
}
