import { toolFilePaths } from '../../../src/shared/toolLabel';
import type { FileChangeRecord, ToolCallState } from '@shared/types';

const normalize = (path: string) => path.replace(/\\/g, '/').replace(/^\.\//, '');
const mutations = new Set(['Write', 'Edit', 'MultiEdit', 'Update', 'NotebookEdit']);

export function groupTimelineDiffs(tools: ToolCallState[], changes: FileChangeRecord[]) {
  const byTool = new Map<string, FileChangeRecord[]>();
  const unmatched: FileChangeRecord[] = [];
  const legacyPaths = new Map<string, string>();
  const owners = new Map<string, string>();
  for (const change of changes) {
    if (change.toolUseId) continue;
    legacyPaths.set(normalize(change.filePath), change.id);
    legacyPaths.set(normalize(change.relativePath), change.id);
  }
  const ids = new Set<string>();
  for (const tool of tools) {
    if (tool.isError || !mutations.has(tool.toolName)) continue;
    if (tool.status === 'completed' || tool.status === 'running') ids.add(tool.toolUseId);
    // Older sessions lack call IDs. Only the last successful writer owns the cumulative diff.
    if (tool.status === 'completed') {
      for (const path of toolFilePaths(tool)) {
        const id = legacyPaths.get(normalize(path));
        if (id) owners.set(id, tool.toolUseId);
      }
    }
  }
  for (const change of changes) {
    const id = change.toolUseId ?? owners.get(change.id);
    if (!id || !ids.has(id)) {
      unmatched.push(change);
      continue;
    }
    const group = byTool.get(id) ?? [];
    group.push(change);
    byTool.set(id, group);
  }
  return { byTool, unmatched };
}
