const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep']);

export type LoopBreakKind = 'identical-call' | 'repeated-error' | 'consecutive-errors';

export interface LoopBreakDecision {
  triggered: boolean;
  kind?: LoopBreakKind;
  toolName?: string;
  repeatCount?: number;
  reason?: string;
  detail?: string;
}

export interface LoopBreakerOptions {
  /** Threshold for consecutive identical tool+args calls (clamped 3..10, default 4) */
  identicalCallThreshold?: number;
  /** Threshold for repeated identical errors without substantive progress (clamped 3..10, default 4) */
  repeatedErrorThreshold?: number;
  /** Threshold for any consecutive tool errors in a row without a successful call (default min(5, threshold+1)) */
  maxConsecutiveErrors?: number;
}

function clampThreshold(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(3, Math.min(10, Math.floor(value)));
}

/**
 * Deterministic stable JSON serialization (object keys sorted recursively)
 * so semantically identical tool arguments always produce the same signature.
 */
export function canonicalizeArgs(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeArgs(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries = keys
      .filter((k) => record[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalizeArgs(record[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/**
 * Normalizes tool error output by stripping volatile timestamps, durations,
 * UUIDs, and excess whitespace so repeated identical failures match reliably.
 */
export function normalizeErrorSignature(text: string): string {
  const cleaned = text
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<ts>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '<dur>')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 240);
}

/**
 * Detects unproductive tool-call loops during a single agent turn:
 * 1. Identical tool + canonical args invoked consecutively N times (or alternating A-B-A-B cycle).
 * 2. Repeated identical tool errors without substantive (non-read-only) progress in between.
 * 3. Consecutive tool failures in a row without any successful tool call.
 */
export class LoopBreaker {
  private readonly identicalCallThreshold: number;
  private readonly repeatedErrorThreshold: number;
  private readonly maxConsecutiveErrors: number;

  private lastCallSig: string | null = null;
  private consecutiveIdenticalCount = 0;
  private readonly recentCallSigs: string[] = [];

  private consecutiveErrorCount = 0;
  private readonly stagnantErrorCounts = new Map<string, number>();

  constructor(options: LoopBreakerOptions = {}) {
    this.identicalCallThreshold = clampThreshold(options.identicalCallThreshold, 4);
    this.repeatedErrorThreshold = clampThreshold(options.repeatedErrorThreshold, 4);
    this.maxConsecutiveErrors =
      typeof options.maxConsecutiveErrors === 'number' && Number.isFinite(options.maxConsecutiveErrors)
        ? Math.max(3, Math.floor(options.maxConsecutiveErrors))
        : Math.max(this.repeatedErrorThreshold + 1, 5);
  }

  private buildCallSignature(toolName: string, args: unknown): string {
    return `${toolName}::${canonicalizeArgs(args)}`;
  }

  /**
   * Checks whether executing the upcoming tool call would immediately cross
   * the identical-call or alternating A-B cycle threshold, allowing us to pause
   * before wasting another redundant execution.
   */
  checkBeforeCall(toolName: string, args: unknown): LoopBreakDecision {
    const callSig = this.buildCallSignature(toolName, args);

    // 1. Consecutive identical tool + arguments
    const projectedIdentical = callSig === this.lastCallSig ? this.consecutiveIdenticalCount + 1 : 1;
    if (projectedIdentical >= this.identicalCallThreshold) {
      return {
        triggered: true,
        kind: 'identical-call',
        toolName,
        repeatCount: projectedIdentical,
        reason: `Loop detected: ${toolName} was called ${projectedIdentical} times in a row with identical arguments.`,
        detail: `Arguments: ${canonicalizeArgs(args).slice(0, 180)}`,
      };
    }

    // 2. Period-2 alternating identical cycle (A -> B -> A -> B -> A -> B)
    const minCycleLen = Math.max(6, this.identicalCallThreshold * 2);
    const projectedHistory = [...this.recentCallSigs, callSig];
    if (projectedHistory.length >= minCycleLen) {
      const tail = projectedHistory.slice(-minCycleLen);
      const a = tail[0];
      const b = tail[1];
      if (a !== b) {
        let isAlternating = true;
        for (let i = 0; i < tail.length; i++) {
          if (tail[i] !== (i % 2 === 0 ? a : b)) {
            isAlternating = false;
            break;
          }
        }
        if (isAlternating) {
          const cycles = Math.floor(minCycleLen / 2);
          return {
            triggered: true,
            kind: 'identical-call',
            toolName,
            repeatCount: cycles,
            reason: `Loop detected: agent is alternating between the same two tool calls (${cycles} repeated cycles) with no progress.`,
            detail: `Latest tool: ${toolName}`,
          };
        }
      }
    }

    return { triggered: false };
  }

  /**
   * Records a completed tool call and returns whether the circuit breaker
   * should pause execution immediately.
   */
  recordAfterCall(
    toolName: string,
    args: unknown,
    isError: boolean,
    resultText = '',
  ): LoopBreakDecision {
    const callSig = this.buildCallSignature(toolName, args);

    if (callSig === this.lastCallSig) {
      this.consecutiveIdenticalCount += 1;
    } else {
      this.lastCallSig = callSig;
      this.consecutiveIdenticalCount = 1;
    }

    this.recentCallSigs.push(callSig);
    if (this.recentCallSigs.length > 24) {
      this.recentCallSigs.shift();
    }

    if (this.consecutiveIdenticalCount >= this.identicalCallThreshold) {
      return {
        triggered: true,
        kind: 'identical-call',
        toolName,
        repeatCount: this.consecutiveIdenticalCount,
        reason: `Loop detected: ${toolName} was called ${this.consecutiveIdenticalCount} consecutive times with identical arguments.`,
        detail: `Arguments: ${canonicalizeArgs(args).slice(0, 180)}`,
      };
    }

    if (isError) {
      this.consecutiveErrorCount += 1;

      const normErr = normalizeErrorSignature(resultText || 'Unknown error');
      const errKey = `${toolName}::${normErr}`;
      const sameErrCount = (this.stagnantErrorCounts.get(errKey) ?? 0) + 1;
      this.stagnantErrorCounts.set(errKey, sameErrCount);

      if (sameErrCount >= this.repeatedErrorThreshold) {
        return {
          triggered: true,
          kind: 'repeated-error',
          toolName,
          repeatCount: sameErrCount,
          reason: `Circuit breaker paused: ${toolName} failed ${sameErrCount} times with the same error and no substantive progress.`,
          detail: normErr.slice(0, 200),
        };
      }

      if (this.consecutiveErrorCount >= this.maxConsecutiveErrors) {
        return {
          triggered: true,
          kind: 'consecutive-errors',
          toolName,
          repeatCount: this.consecutiveErrorCount,
          reason: `Circuit breaker paused: ${this.consecutiveErrorCount} consecutive tool calls failed in a row.`,
          detail: normErr.slice(0, 200),
        };
      }
    } else {
      this.consecutiveErrorCount = 0;
      // Only substantive non-read-only progress (e.g., successful Edit/Write/Bash) clears stagnant error streaks.
      // Pure read-only exploration (Read/Glob/Grep) in between identical Edit/Bash failures does not hide a loop.
      if (!READ_ONLY_TOOLS.has(toolName)) {
        this.stagnantErrorCounts.clear();
      }
    }

    return { triggered: false };
  }

  reset(): void {
    this.lastCallSig = null;
    this.consecutiveIdenticalCount = 0;
    this.recentCallSigs.length = 0;
    this.consecutiveErrorCount = 0;
    this.stagnantErrorCounts.clear();
  }
}
