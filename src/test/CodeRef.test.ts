import { describe, expect, it } from 'vitest';
import {
  findEnclosingSymbol,
  formatCodeRefLabel,
  snippetsEquivalent,
  type SimpleSymbol,
} from '../shared/codeRef.js';

const symbols: SimpleSymbol[] = [
  {
    name: 'AuthService',
    kind: 'Class',
    startLine: 10,
    endLine: 120,
    children: [
      { name: 'config', kind: 'Property', startLine: 12, endLine: 12 },
      {
        name: 'validateToken',
        kind: 'Method',
        startLine: 42,
        endLine: 68,
        children: [{ name: 'decoded', kind: 'Variable', startLine: 45, endLine: 47 }],
      },
    ],
  },
  { name: 'DEFAULT_TTL', kind: 'Constant', startLine: 2, endLine: 2 },
];

describe('REQ-08 semantic code references', () => {
  it('finds the deepest enclosing function/class, preferring functions over inner variables', () => {
    expect(findEnclosingSymbol(symbols, 50, 55)?.name).toBe('validateToken');
    // Selection fully inside a variable declaration still reports the enclosing method
    expect(findEnclosingSymbol(symbols, 45, 46)?.name).toBe('validateToken');
    expect(findEnclosingSymbol(symbols, 30, 80)?.name).toBe('AuthService');
    expect(findEnclosingSymbol(symbols, 2, 2)?.name).toBe('DEFAULT_TTL');
    expect(findEnclosingSymbol(symbols, 200, 210)).toBeUndefined();
  });

  it('formats semantic labels with symbol or first-line preview', () => {
    expect(formatCodeRefLabel({ relativePath: 'src/auth.ts', startLine: 42, endLine: 68, symbolName: 'validateToken' })).toBe(
      'auth.ts · validateToken (L42-68)',
    );
    expect(
      formatCodeRefLabel({ relativePath: 'src/util.ts', startLine: 3, endLine: 9, code: '\n  const x = compute(a, b);\n  return x;' }),
    ).toBe('util.ts · const x = compute(a, b); (L3-9, 7 lines)');
  });

  it('detects drift whitespace-insensitively', () => {
    expect(snippetsEquivalent('a\r\nb  \n', 'a\nb')).toBe(true);
    expect(snippetsEquivalent('a\nb', 'a\nc')).toBe(false);
  });
});
