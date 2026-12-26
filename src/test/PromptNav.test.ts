import { describe, expect, it } from 'vitest';
import { buildPromptNavItems, findActivePrompt } from '../shared/promptNav.js';

describe('REQ-11 prompt navigation', () => {
  it('builds one dot per user prompt with numbered, whitespace-collapsed previews', () => {
    const items = buildPromptNavItems([
      { id: 'u1', role: 'user', content: 'Fix   the\nlogin bug' },
      { id: 'a1', role: 'assistant', content: 'ok' },
      { id: 's1', role: 'system', content: 'compacted' },
      { id: 'u2', role: 'user', content: 'x'.repeat(300) },
    ]);
    expect(items.map((i) => [i.id, i.index])).toEqual([
      ['u1', 1],
      ['u2', 2],
    ]);
    expect(items[0].preview).toBe('Fix the login bug');
    expect(items[1].preview.length).toBe(140);
  });

  it('tracks the active prompt from viewport positions', () => {
    const positions = [
      { id: 'u1', top: -900 },
      { id: 'u2', top: -100 },
      { id: 'u3', top: 300 },
    ];
    expect(findActivePrompt(positions, 48)).toBe('u2');
    expect(findActivePrompt(positions, 400)).toBe('u3');
    expect(findActivePrompt([{ id: 'u1', top: 200 }], 48)).toBe('u1');
    expect(findActivePrompt([], 48)).toBeNull();
  });
});
