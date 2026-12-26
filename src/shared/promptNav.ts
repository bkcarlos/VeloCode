/** REQ-11: one navigation dot per user prompt. */
export interface PromptNavItem {
  id: string;
  index: number;
  preview: string;
}

export function buildPromptNavItems(messages: Array<{ id: string; role: string; content: string }>): PromptNavItem[] {
  const items: PromptNavItem[] = [];
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const preview = m.content.replace(/\s+/g, ' ').trim().slice(0, 140);
    items.push({ id: m.id, index: items.length + 1, preview });
  }
  return items;
}

/** Returns the id of the last prompt whose top edge is at/above the viewport anchor. */
export function findActivePrompt(
  positions: Array<{ id: string; top: number }>,
  anchor: number,
): string | null {
  const index = activePromptIndex(positions.length, i => positions[i].top, anchor);
  return positions[index]?.id ?? null;
}

/** Read only O(log n) DOM positions even when a fast jump skips observer thresholds. */
export function activePromptIndex(count: number, topAt: (index: number) => number, anchor: number): number {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (topAt(mid) <= anchor) lo = mid + 1;
    else hi = mid;
  }
  return count ? Math.max(0, lo - 1) : -1;
}
