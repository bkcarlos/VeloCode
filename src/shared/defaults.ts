import type {
  ExecutionBudgetConfig,
  SecurityPolicyConfig,
  ThinkingPreferences,
} from './types.js';

export interface BuiltinRule {
  id: string;
  pattern: string;
  description: string;
}

/**
 * Hard-denied shell patterns: always rejected by PreToolUse hook with clear feedback to the model.
 */
export const BUILTIN_DENY_SHELL_RULES: BuiltinRule[] = [
  {
    id: 'deny-rm-root-or-home',
    pattern: String.raw`\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)\s+(/(\*|\s|$)|~(/|\s|$)|\$HOME(/|\s|$)|\.\./\.\.)`,
    description: 'Destructive recursive deletion targeting root, home, or parent directories',
  },
  {
    id: 'deny-fork-bomb',
    pattern: String.raw`:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:`,
    description: 'Shell fork bomb detected',
  },
  {
    id: 'deny-disk-wipe',
    pattern: String.raw`\b(mkfs(\.[a-z0-9]+)?|fdisk|diskutil\s+eraseDisk|dd\s+if=/dev/(zero|random|urandom)\s+of=/dev/)`,
    description: 'Low-level disk format or wipe command',
  },
  {
    id: 'deny-pipe-to-shell',
    pattern: String.raw`\b(curl|wget)\b[^|\n]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b`,
    description: 'Piping remote script directly into shell interpreter',
  },
  {
    id: 'deny-chmod-root',
    pattern: String.raw`\bchmod\s+(-[a-zA-Z]*R[a-zA-Z]*\s+)?777\s+/(\s|$)`,
    description: 'Unsafe recursive chmod 777 on root filesystem',
  },
  {
    id: 'deny-shutdown',
    pattern: String.raw`\b(shutdown|reboot|halt|poweroff)\b`,
    description: 'System power control command',
  },
];

/**
 * High-risk shell patterns: trigger inline confirmation card in Webview (never a blocking OS modal).
 */
export const BUILTIN_ASK_SHELL_RULES: BuiltinRule[] = [
  {
    id: 'ask-git-force-push',
    pattern: String.raw`\bgit\s+push\b[^\n]*(\s--force\b|\s-f\b|\s--force-with-lease\b)`,
    description: 'Force pushing to a remote Git repository',
  },
  {
    id: 'ask-git-reset-hard',
    pattern: String.raw`\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f|checkout\s+--\s+\.)`,
    description: 'Destructive Git working tree reset/clean',
  },
  {
    id: 'ask-rm-rf-any',
    pattern: String.raw`\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b`,
    description: 'Recursive forced file deletion (rm -rf)',
  },
  {
    id: 'ask-sudo',
    pattern: String.raw`(^|[;&|]\s*)sudo\s+`,
    description: 'Elevated privilege execution (sudo)',
  },
  {
    id: 'ask-publish-deploy',
    pattern: String.raw`\b(npm|pnpm|yarn)\s+publish\b|\bkubectl\s+(delete|apply)\b|\bterraform\s+(apply|destroy)\b`,
    description: 'Package publishing or infrastructure mutation command',
  },
];

export const DEFAULT_SENSITIVE_FILE_PATTERNS: string[] = [
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/*id_rsa*',
  '**/*id_ed25519*',
  '**/.git/config',
];

export const DEFAULT_SECURITY_POLICY: SecurityPolicyConfig = {
  approvalMode: 'accept-edits',
  customDenyPatterns: [],
  customAskPatterns: [],
  sensitiveFilePatterns: [...DEFAULT_SENSITIVE_FILE_PATTERNS],
  allowedCommandPrefixes: [],
  hooks: [],
  sandbox: {
    enabled: false,
    allowNetwork: true,
  },
  enableWebTools: true,
};

export const DEFAULT_EXECUTION_BUDGET: ExecutionBudgetConfig = {
  mode: 'unlimited',
  maxTurns: 0,
  maxTokenBudget: 0,
  loopBreakerThreshold: 4,
};

export const DEFAULT_THINKING_PREFERENCES: ThinkingPreferences = {
  reasoningEffort: 'medium',
  displayMode: 'auto-collapse',
};
