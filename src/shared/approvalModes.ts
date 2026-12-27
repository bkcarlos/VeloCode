import type { CanonicalApprovalMode } from './types.js';

// Non-interactive and elevated modes require an explicit selection.
export const modeCycle: CanonicalApprovalMode[] = ['default', 'acceptEdits', 'plan', 'auto'];

export function parseApprovalMode(value: string): CanonicalApprovalMode | undefined {
  switch (value.trim().toLowerCase()) {
    case 'manual':
    case 'default': return 'default';
    case 'acceptedits':
    case 'accept-edits':
    case 'silent-safe': return 'acceptEdits';
    case 'plan': return 'plan';
    case 'auto': return 'auto';
    case 'dontask': return 'dontAsk';
    case 'bypasspermissions': return 'bypassPermissions';
    case 'strict':
    case 'strict-confirm': return 'strict';
  }
}

export function normalizeApprovalMode(mode?: string): CanonicalApprovalMode {
  return parseApprovalMode(mode ?? '') ?? 'default';
}

export function nextApprovalMode(current: string): CanonicalApprovalMode {
  const index = modeCycle.indexOf(normalizeApprovalMode(current));
  return modeCycle[(index + 1) % modeCycle.length];
}
