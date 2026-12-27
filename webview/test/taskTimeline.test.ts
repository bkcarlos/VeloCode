import { describe, expect, it } from 'vitest';
import type { MessageSegment, TaskPlanState, ToolCallState } from '../../src/shared/types';
import { taskBoundaries } from '../src/utils/taskTimeline';

const plan: TaskPlanState = {
  updatedAt: 1,
  items: [
    { id: 'a', content: 'Inspect', status: 'completed' },
    { id: 'b', content: 'Edit', status: 'completed' },
  ],
};
const text: MessageSegment = { type: 'text', text: 'Next action' };
const tool = (toolUseId: string): MessageSegment => ({ type: 'tool', toolUseId });

function update(toolUseId: string, active: number, legacy = false): ToolCallState {
  const todos = plan.items.map(({ id, content }, index) => ({
    id, content, status: index === active ? 'in_progress' : index < active ? 'completed' : 'pending',
  }));
  return {
    toolUseId, toolName: legacy ? 'UpdatePlan' : 'TodoWrite', startedAt: 1, status: 'completed',
    input: legacy ? { steps: todos.map(({ content, status }) => ({ step: content, status })) } : { todos },
  };
}

describe('task timeline', () => {
  it('keeps the same boundaries during streaming and after the final completion update', () => {
    const segments = [text, tool('a'), tool('read'), tool('repeat'), text, tool('b'), tool('edit'), tool('done'), text];
    const calls = [update('a', 0), update('repeat', 0), update('b', 1, true), update('done', 2)];
    const tools = new Map(calls.map(call => [call.toolUseId, call]));
    const live: TaskPlanState = { ...plan, items: [plan.items[0], { ...plan.items[1], status: 'in_progress' }] };
    const expected = [[0, 0], [4, 1]];
    expect([...taskBoundaries(segments.slice(0, 7), tools, live)]).toEqual(expected);
    expect([...taskBoundaries(segments, tools, plan)]).toEqual(expected);
  });

  it('matches renamed tasks by explicit ID and ignores failed updates', () => {
    const tools = new Map([['a', update('a', 0)], ['b', update('b', 1)]]);
    tools.get('b')!.status = 'error';
    const renamed = { ...plan, items: [{ ...plan.items[0], content: 'Review' }, plan.items[1]] };
    expect([...taskBoundaries([tool('a'), tool('b')], tools, renamed)]).toEqual([[0, 0]]);
  });

  it('leaves the original checklist available when there is no usable snapshot', () => {
    expect(taskBoundaries([text], new Map(), plan).size).toBe(0);
    expect(taskBoundaries([tool('done')], new Map([['done', update('done', 2)]]), plan).size).toBe(0);
  });
});
