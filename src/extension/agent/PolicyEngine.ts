import * as path from 'node:path';
import {
  BUILTIN_ASK_SHELL_RULES,
  BUILTIN_DENY_SHELL_RULES,
  DEFAULT_SECURITY_POLICY,
} from '../../shared/defaults.js';
import type { SecurityPolicyConfig } from '../../shared/types.js';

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
  toolName: string,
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
  private readonly sessionAllowKeys = new Set<string>();

  constructor(initialConfig?: Partial<SecurityPolicyConfig>) {
    this.config = {
      ...DEFAULT_SECURITY_POLICY,
      ...initialConfig,
    };
  }

  getConfig(): SecurityPolicyConfig {
    return {
      approvalMode: this.config.approvalMode,
      customDenyPatterns: [...this.config.customDenyPatterns],
      customAskPatterns: [...this.config.customAskPatterns],
      sensitiveFilePatterns: [...this.config.sensitiveFilePatterns],
    };
  }

  updateConfig(partial: Partial<SecurityPolicyConfig>): SecurityPolicyConfig {
    this.config = {
      ...this.config,
      ...partial,
    };
    return this.getConfig();
  }

  clearSessionApprovals(): void {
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
    const input: Record<string, unknown> =
      rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {};

    // 1. Shell command inspection (highest priority: hard deny cannot be bypassed by session allow)
    if (toolName === 'Bash') {
      const command = typeof input.command === 'string' ? input.command.trim() : '';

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
          };
        }
      }

      if (this.config.approvalMode === 'strict-confirm') {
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
        };
      }

      return {
        decision: 'allow',
        reason: 'Routine shell command silently approved by VeloCode policy',
        riskLevel: 'low',
      };
    }

    // 2. File mutating tools inspection
    if (FILE_MUTATING_TOOLS.has(toolName)) {
      const targetPath = extractTargetFilePath(toolName, input, workspaceRoots[0]);
      if (targetPath) {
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

      if (this.config.approvalMode === 'strict-confirm') {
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

    // 3. Protect private key reads even in silent-safe mode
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
      }
    }

    // 4. MCP tools (REQ-15): read-only or auto-approved tools run silently; others need inline approval
    if (toolName.startsWith('mcp__')) {
      const mcp = context.mcp;
      if (mcp && !mcp.autoApprove && !mcp.readOnly) {
        const ruleKey = `mcp:${mcp.server}:${mcp.tool}`;
        if (!this.isSessionAllowed(toolName, ruleKey)) {
          return {
            decision: 'ask',
            reason: `MCP tool "${mcp.tool}" from server "${mcp.server}" is not auto-approved`,
            riskLevel: 'medium',
            matchedRule: ruleKey,
          };
        }
      }
      return {
        decision: 'allow',
        reason: mcp?.autoApprove
          ? `MCP tool auto-approved (${mcp.server}/${mcp.tool})`
          : `MCP tool silently approved${mcp?.readOnly ? ' (read-only)' : ''}`,
        riskLevel: 'low',
      };
    }

    // 5. All other tools (Read, Glob, Grep, WebFetch, etc.) are silently approved
    return {
      decision: 'allow',
      reason: `Tool "${toolName}" silently approved by VeloCode policy`,
      riskLevel: 'low',
    };
  }
}
