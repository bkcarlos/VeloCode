import type { CompactionNotice } from './types.js';

export const STEERING_PROMPT_PREFIX =
  '[Real-time steering from the user — apply this guidance to your very next decisions without discarding prior progress]';

export const COMPACTION_SUMMARY_TAG = '[VeloCode Context Summary]';

/**
 * Appends a compaction notice to an assistant turn's notice list, coalescing
 * consecutive L1 pruning notices into a single cumulative row so long runs do
 * not spam stacked "Auto-pruned (L1)" banners in the UI.
 */
export function appendCompactionNotice(
  list: CompactionNotice[],
  notice: CompactionNotice,
): void {
  const prev = list.length > 0 ? list[list.length - 1] : undefined;
  if (prev && prev.level === 'L1' && notice.level === 'L1') {
    const prevSaved = Math.max(0, prev.beforeTokens - prev.afterTokens);
    const newSaved = Math.max(0, notice.beforeTokens - notice.afterTokens);
    const afterTokens = notice.afterTokens;
    list[list.length - 1] = {
      ...prev,
      beforeTokens: afterTokens + prevSaved + newSaved,
      afterTokens,
      compactedMessagesCount: prev.compactedMessagesCount + notice.compactedMessagesCount,
      timestamp: notice.timestamp,
    };
    return;
  }
  list.push(notice);
}
