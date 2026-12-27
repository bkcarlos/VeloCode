import { describe, expect, it } from 'vitest';
import type { FileChangeRecord, ToolCallState } from '../../src/shared/types';
import { groupTimelineDiffs } from '../src/utils/diffTimeline';

const write: ToolCallState = {
  toolUseId: 'w', toolName: 'Write', input: { file_path: '/repo/src/a' }, status: 'completed', startedAt: 1,
};
const change: FileChangeRecord = {
  id: 'a', turnId: 't', filePath: '/repo/src/a', relativePath: 'src/a',
  status: 'modified', addedLines: 2, removedLines: 1,
};

describe('timeline diffs', () => {
  it('shows the actual write snapshot as soon as it arrives, before tool completion', () => {
    const record = { ...change, toolUseId: 'w' };
    const result = groupTimelineDiffs([{ ...write, status: 'running' }], [record]);
    expect(result.byTool.get('w')).toEqual([record]);
    expect(result.unmatched).toEqual([]);
  });

  it('groups a legacy batch under the last successful writer, not a read or failed edit', () => {
    const batch = { ...write, toolName: 'MultiEdit', toolUseId: 'batch',
      input: { files: [{ file_path: './src/a' }, { file_path: 'src\\b' }] } };
    const b = { ...change, id: 'b', filePath: '/repo/src/b', relativePath: 'src/b' };
    const result = groupTimelineDiffs([write, batch,
      { ...write, toolUseId: 'read', toolName: 'Read' },
      { ...write, toolUseId: 'failed', toolName: 'Edit', isError: true },
    ], [change, b]);
    expect([...result.byTool]).toEqual([['batch', [change, b]]]);
    expect(result.unmatched).toEqual([]);
  });

  it('keeps an orphaned snapshot visible without attributing it to a different call', () => {
    const record = { ...change, toolUseId: 'missing' };
    expect(groupTimelineDiffs([write], [record]).unmatched).toEqual([record]);
  });
});
