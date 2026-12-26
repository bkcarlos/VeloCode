import { describe, expect, it } from 'vitest';
import { toolFileLabel, toolFilePaths, toolSecondaryLabel } from '../shared/toolLabel.js';

describe('compact tool labels', () => {
  it.each(['Read', 'Edit', 'Write', 'MultiEdit'])('uses only the basename for %s labels', (toolName) => {
    const tool = { toolName, input: { file_path: '/workspace/src/auth.ts' } };
    expect(toolFileLabel(tool)).toBe('auth.ts');
    expect(toolFilePaths(tool)).toEqual(['/workspace/src/auth.ts']);
    expect(toolSecondaryLabel(tool)).toBe('');
  });

  it('keeps read line numbers but hides directory suffixes for searches', () => {
    const read = { toolName: 'Read', input: { path: 'src/auth.ts', offset: 40, limit: 81 } };
    expect(toolSecondaryLabel(read)).toBe('L40-120');
    for (const toolName of ['Glob', 'Grep']) {
      const tool = { toolName, input: { path: '/workspace/src', pattern: 'auth' } };
      expect(toolSecondaryLabel(tool)).toBe('');
      expect(toolFilePaths(tool)).toEqual(['/workspace/src']);
    }
  });

  it('lists all basenames for a multi-file edit and retains exact paths for hover', () => {
    const files = [{ file_path: 'src/auth.ts' }, { file_path: 'C:\\workspace\\lib\\auth.ts' }];
    const tool = { toolName: 'MultiEdit', input: { files } };
    expect(toolFileLabel(tool)).toBe('auth.ts, auth.ts');
    expect(toolFilePaths(tool)).toEqual(files.map((file) => file.file_path));
    expect(toolSecondaryLabel(tool)).toBe('');
  });
});
