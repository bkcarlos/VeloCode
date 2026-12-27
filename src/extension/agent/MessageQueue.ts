import * as crypto from 'node:crypto';
import type {
  AttachedContext,
  CodeSnippetRef,
  ImageAttachment,
  MessageQueueState,
  PendingSteer,
  QueuePauseReason,
  QueuedMessage,
} from '../../shared/types.js';

/**
 * Internal queued entry: the public `QueuedMessage` plus the IDE context snapshot
 * captured at enqueue time (so the queued prompt reflects what the user saw when queuing).
 */
export interface QueuedEntry extends QueuedMessage {
  /** `<ide_context>…</ide_context>\n\n` prefix snapshot (empty when no context attached) */
  contextPrefix: string;
  /** REQ-08: structured code selections captured at enqueue time */
  contextSnippets?: CodeSnippetRef[];
}

/**
 * Extension-side queue state machine for REQ-03 (Queue & Steering).
 *
 * - Follow-up messages submitted while a turn is running are queued here (editable,
 *   removable, re-orderable) and drained sequentially once the active turn settles.
 * - The queue auto-pauses when the previous turn errors, is aborted, hits a circuit
 *   breaker/budget pause, or is blocked on an inline approval checkpoint.
 * - Real-time steering messages awaiting injection are tracked as `pendingSteers`
 *   purely for UI visibility; injection itself is handled by Pi Agent `agent.steer()`.
 */
export class MessageQueue {
  private items: QueuedEntry[] = [];
  private steers: PendingSteer[] = [];
  private paused = false;
  private pauseReason?: QueuePauseReason;
  private pauseDetail?: string;

  constructor(private readonly onChange: (state: MessageQueueState) => void = () => {}) {}

  getState(): MessageQueueState {
    return {
      items: this.items.map(({ contextPrefix: _prefix, contextSnippets: _snips, ...pub }) => ({
        ...pub,
        // Keep queue events light: image payloads stay in the extension host
        images: pub.images?.map((img) => ({ ...img, data: '' })),
      })),
      pendingSteers: this.steers.map((s) => ({ ...s })),
      paused: this.paused,
      pauseReason: this.paused ? this.pauseReason : undefined,
      pauseDetail: this.paused ? this.pauseDetail : undefined,
    };
  }

  size(): number {
    return this.items.length;
  }

  isEmpty(): boolean {
    return this.items.length === 0;
  }

  isPaused(): boolean {
    return this.paused;
  }

  getPauseReason(): QueuePauseReason | undefined {
    return this.paused ? this.pauseReason : undefined;
  }

  enqueue(
    text: string,
    context: AttachedContext | undefined,
    contextPrefix: string,
    labels: string[],
    snippets?: CodeSnippetRef[],
    images?: ImageAttachment[],
  ): QueuedEntry {
    const entry: QueuedEntry = {
      id: `q_${crypto.randomUUID().slice(0, 10)}`,
      text,
      context,
      images: images && images.length > 0 ? images : undefined,
      contextLabels: labels.length > 0 ? labels : undefined,
      createdAt: Date.now(),
      contextPrefix,
      contextSnippets: snippets && snippets.length > 0 ? snippets : undefined,
    };
    this.items.push(entry);
    this.emit();
    return entry;
  }

  /** Re-inserts entries at the head of the queue (e.g. un-injected steers or a failed dequeue). */
  prepend(entries: QueuedEntry[]): void {
    if (entries.length === 0) return;
    this.items = [...entries, ...this.items];
    this.emit();
  }

  find(id: string): QueuedEntry | undefined {
    return this.items.find((i) => i.id === id);
  }

  update(id: string, text: string): boolean {
    const trimmed = text.trim();
    const target = this.find(id);
    if (!target || !trimmed) {
      return false;
    }
    target.text = trimmed;
    this.emit();
    return true;
  }

  remove(id: string): QueuedEntry | undefined {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0) {
      return undefined;
    }
    const [removed] = this.items.splice(idx, 1);
    if (this.items.length === 0) {
      this.clearPauseState();
    }
    this.emit();
    return removed;
  }

  /**
   * Re-orders items by id. Unknown ids are ignored and any items missing from
   * `orderedIds` keep their relative order at the tail (robust to concurrent dequeues).
   */
  reorder(orderedIds: string[]): void {
    const byId = new Map(this.items.map((i) => [i.id, i]));
    const next: QueuedEntry[] = [];
    for (const id of orderedIds) {
      const entry = byId.get(id);
      if (entry) {
        next.push(entry);
        byId.delete(id);
      }
    }
    for (const entry of this.items) {
      if (byId.has(entry.id)) {
        next.push(entry);
      }
    }
    this.items = next;
    this.emit();
  }

  shift(): QueuedEntry | undefined {
    const next = this.items.shift();
    if (next) {
      this.emit();
    }
    return next;
  }

  clear(): void {
    this.items = [];
    this.steers = [];
    this.clearPauseState();
    this.emit();
  }

  pause(reason: QueuePauseReason, detail?: string): void {
    this.paused = true;
    this.pauseReason = reason;
    this.pauseDetail = detail;
    this.emit();
  }

  resume(): void {
    if (!this.paused) return;
    this.clearPauseState();
    this.emit();
  }

  /** Lifts only an approval-checkpoint pause (other pause reasons stay sticky until manual resume). */
  releaseApprovalPause(): void {
    if (this.paused && this.pauseReason === 'approval') {
      this.resume();
    }
  }

  addPendingSteer(steer: PendingSteer, source?: QueuedEntry): void {
    // Publish the transfer as one state change, without an empty intermediate queue.
    if (source) {
      this.items = this.items.filter(item => item !== source);
      if (!this.items.length) this.clearPauseState();
    }
    this.steers.push(steer);
    this.emit();
  }

  removePendingSteer(id: string): PendingSteer | undefined {
    const idx = this.steers.findIndex((s) => s.id === id);
    if (idx < 0) return undefined;
    const [removed] = this.steers.splice(idx, 1);
    this.emit();
    return removed;
  }

  getPendingSteers(): PendingSteer[] {
    return this.steers.map((s) => ({ ...s }));
  }

  private clearPauseState(): void {
    this.paused = false;
    this.pauseReason = undefined;
    this.pauseDetail = undefined;
  }

  private emit(): void {
    this.onChange(this.getState());
  }
}
