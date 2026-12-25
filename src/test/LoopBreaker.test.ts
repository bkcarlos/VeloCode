import { describe, expect, it } from 'vitest';
import {
  canonicalizeArgs,
  LoopBreaker,
  normalizeErrorSignature,
} from '../extension/agent/LoopBreaker.js';

describe('LoopBreaker', () => {
  it('canonicalizes arguments regardless of key order and normalizes volatile error text', () => {
    expect(canonicalizeArgs({ b: 2, a: 1 })).toBe(canonicalizeArgs({ a: 1, b: 2 }));
    expect(canonicalizeArgs({ nested: { z: 'x', y: [1, 2] } })).toBe(
      canonicalizeArgs({ nested: { y: [1, 2], z: 'x' } }),
    );

    const err1 = normalizeErrorSignature(
      '2026-12-25T10:01:02.123Z Error 550e8400-e29b-41d4-a716-446655440000 failed in 142ms: old_string not found',
    );
    const err2 = normalizeErrorSignature(
      '2026-12-25T10:02:09.999Z Error 11111111-2222-3333-4444-555555555555 failed in 890ms: old_string not found',
    );
    expect(err1).toBe(err2);
  });

  it('allows 60+ varied multi-step tool calls without false positives', () => {
    const breaker = new LoopBreaker({ identicalCallThreshold: 4, repeatedErrorThreshold: 4 });

    for (let i = 1; i <= 65; i++) {
      const toolName = i % 3 === 0 ? 'Edit' : i % 3 === 1 ? 'Read' : 'Bash';
      const args =
        toolName === 'Read'
          ? { file_path: `src/file_${i}.ts`, offset: i }
          : toolName === 'Edit'
            ? { file_path: `src/file_${i}.ts`, old_string: `old_${i}`, new_string: `new_${i}` }
            : { command: `echo step_${i}` };

      expect(breaker.checkBeforeCall(toolName, args).triggered).toBe(false);
      expect(breaker.recordAfterCall(toolName, args, false, 'ok').triggered).toBe(false);
    }
  });

  it('triggers within 4 calls when identical tool + args are repeated consecutively', () => {
    const breaker = new LoopBreaker({ identicalCallThreshold: 4 });
    const argsA = { file_path: 'src/app.ts', offset: 1, limit: 100 };
    const argsB = { limit: 100, offset: 1, file_path: 'src/app.ts' }; // same canonical args

    for (let i = 1; i <= 3; i++) {
      expect(breaker.checkBeforeCall('Read', i % 2 === 0 ? argsB : argsA).triggered).toBe(false);
      expect(breaker.recordAfterCall('Read', i % 2 === 0 ? argsB : argsA, false, 'content').triggered).toBe(false);
    }

    const fourthPre = breaker.checkBeforeCall('Read', argsB);
    expect(fourthPre.triggered).toBe(true);
    expect(fourthPre.kind).toBe('identical-call');
    expect(fourthPre.repeatCount).toBe(4);
    expect(fourthPre.reason).toContain('Read');
  });

  it('triggers on alternating A-B-A-B identical call cycles', () => {
    const breaker = new LoopBreaker({ identicalCallThreshold: 3 });
    const callA = { file_path: 'a.ts' };
    const callB = { file_path: 'b.ts' };

    // 2.5 cycles -> 5 calls recorded
    breaker.recordAfterCall('Read', callA, false, 'a');
    breaker.recordAfterCall('Read', callB, false, 'b');
    breaker.recordAfterCall('Read', callA, false, 'a');
    breaker.recordAfterCall('Read', callB, false, 'b');
    breaker.recordAfterCall('Read', callA, false, 'a');

    // 6th call completes 3 full identical A-B cycles
    const decision = breaker.checkBeforeCall('Read', callB);
    expect(decision.triggered).toBe(true);
    expect(decision.kind).toBe('identical-call');
  });

  it('triggers within 5 calls on repeated identical errors even with read-only checks in between', () => {
    const breaker = new LoopBreaker({ identicalCallThreshold: 4, repeatedErrorThreshold: 4 });

    for (let attempt = 1; attempt <= 3; attempt++) {
      // Slightly different args, same error
      const editRes = breaker.recordAfterCall(
        'Edit',
        { file_path: 'src/auth.ts', old_string: `try_${attempt}`, new_string: 'fixed' },
        true,
        'old_string was not found in src/auth.ts. Read the file first.',
      );
      expect(editRes.triggered).toBe(false);

      // Read-only tool between failed edits does NOT count as substantive progress
      const readRes = breaker.recordAfterCall(
        'Read',
        { file_path: 'src/auth.ts', offset: attempt * 20 },
        false,
        '1 | const x = 1;',
      );
      expect(readRes.triggered).toBe(false);
    }

    // 4th identical Edit error triggers immediately (<= 5)
    const fourth = breaker.recordAfterCall(
      'Edit',
      { file_path: 'src/auth.ts', old_string: 'try_4', new_string: 'fixed' },
      true,
      'old_string was not found in src/auth.ts. Read the file first.',
    );
    expect(fourth.triggered).toBe(true);
    expect(fourth.kind).toBe('repeated-error');
    expect(fourth.repeatCount).toBe(4);
    expect(fourth.reason).toContain('Edit');
  });

  it('clears stagnant error streaks after substantive non-read-only progress', () => {
    const breaker = new LoopBreaker({ repeatedErrorThreshold: 4 });

    for (let i = 1; i <= 3; i++) {
      expect(
        breaker.recordAfterCall('Bash', { command: `pnpm test --grep t${i}` }, true, 'AssertionError: expected 1 to be 2')
          .triggered,
      ).toBe(false);
    }

    // Substantive edit succeeds -> resets stagnant error streak
    expect(
      breaker.recordAfterCall('Edit', { file_path: 'src/math.ts', old_string: '1', new_string: '2' }, false, 'Applied 1 edit')
        .triggered,
    ).toBe(false);

    // A new test failure starts fresh at count 1
    expect(
      breaker.recordAfterCall('Bash', { command: 'pnpm test' }, true, 'AssertionError: expected 1 to be 2')
        .triggered,
    ).toBe(false);
  });

  it('triggers on 5 consecutive varying tool errors without any success', () => {
    const breaker = new LoopBreaker({ repeatedErrorThreshold: 4 });

    for (let i = 1; i <= 4; i++) {
      expect(
        breaker.recordAfterCall('Bash', { command: `cmd_${i}` }, true, `Unique error #${i}`)
          .triggered,
      ).toBe(false);
    }

    const fifth = breaker.recordAfterCall('Bash', { command: 'cmd_5' }, true, 'Unique error #5');
    expect(fifth.triggered).toBe(true);
    expect(fifth.kind).toBe('consecutive-errors');
    expect(fifth.repeatCount).toBe(5);
  });
});
