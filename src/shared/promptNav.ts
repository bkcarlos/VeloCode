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
  let active: string | null = positions[0]?.id ?? null;
  for (const p of positions) {
    if (p.top <= anchor) active = p.id;
    else break;
  }
  return active;
}
