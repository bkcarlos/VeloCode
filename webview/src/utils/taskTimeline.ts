import type { MessageSegment, TaskPlanState, ToolCallState } from '@shared/types';

// Recover boundaries from the original calls, but display status from the latest plan.
export function taskBoundaries(
  segments: MessageSegment[],
  tools: ReadonlyMap<string, ToolCallState>,
  plan: TaskPlanState,
): Map<number, number> {
  const starts = new Map<number, number>();
  let previous = -1;
  let lastBoundary = -1;
  segments.forEach((segment, index) => {
    if (segment.type !== 'tool') return;
    const tool = tools.get(segment.toolUseId);
    if (!tool || tool.status !== 'completed' || tool.isError) return;
    const todos = tool.toolName === 'TodoWrite';
    if (!todos && tool.toolName !== 'UpdatePlan') return;
    const items = todos ? tool.input.todos : tool.input.steps;
    if (!Array.isArray(items)) return;
    const active = items.findIndex(item => item?.status === 'in_progress');
    if (active < 0) return;
    const item = items[active];
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const label = String(todos ? item.content : item.step).trim();
    let step = id ? plan.items.findIndex(entry => entry.id === id) : -1;
    if (step < 0 && plan.items[active]?.content === label) step = active;
    if (step < 0) step = plan.items.findIndex(entry => entry.content === label);
    if (step < 0 || step === previous) return;

    // The assistant usually announces the next action just before publishing the update.
    let start = index;
    while (start > lastBoundary + 1 && ['text', 'thinking'].includes(segments[start - 1].type)) start--;
    starts.set(start, step);
    previous = step;
    lastBoundary = index;
  });
  return starts;
}
