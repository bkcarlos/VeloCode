import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Type } from '@mariozechner/pi-ai';
import { afterEach, describe, expect, it } from 'vitest';
import { formatReadLabel, groupReadsByFile, parseNumberedLines, readRangeOf } from '../shared/readLabel.js';
import { createCodingTools } from '../extension/agent/tools.js';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

function readTool(id: string, file: string, meta?: { startLine: number; endLine: number; totalLines: number; truncated?: boolean }, input: Record<string, unknown> = {}) {
  return {
    toolUseId: id,
    toolName: 'Read',
    status: meta ? 'completed' : 'running',
    input: { file_path: file, ...input },
    readMeta: meta ? { truncated: false, ...meta } : undefined,
  };
}

describe('REQ-09 read labels', () => {
  it('formats exact ranges, whole-file reads and running reads', () => {
    expect(readRangeOf(readTool('a', 'src/auth.ts', { startLine: 40, endLine: 120, totalLines: 300 })).label).toBe('40-120');
    expect(readRangeOf(readTool('b', 'src/auth.ts', { startLine: 1, endLine: 30, totalLines: 30 })).label).toBe('all');
    expect(readRangeOf(readTool('c', 'src/auth.ts', undefined, { offset: 10, limit: 5 })).label).toBe('10-14');
    expect(readRangeOf(readTool('d', 'x.ts', { startLine: 1, endLine: 30, totalLines: 30, truncated: true })).isAll).toBe(false);
  });

  it('aggregates multiple reads of the same file into one label', () => {
    const groups = groupReadsByFile([
      readTool('1', 'src/auth.ts', { startLine: 180, endLine: 240, totalLines: 400 }),
      readTool('2', 'src/other.ts', { startLine: 1, endLine: 10, totalLines: 10 }),
      readTool('3', 'src/auth.ts', { startLine: 1, endLine: 50, totalLines: 400 }),
      readTool('4', 'src/auth.ts', { startLine: 1, endLine: 50, totalLines: 400 }),
    ]);
    expect(groups).toHaveLength(2);
    expect(formatReadLabel('auth.ts', groups[0].ranges)).toBe('read auth.ts:1-50, 180-240');
    expect(groups[0].tools).toHaveLength(3);
    expect(formatReadLabel('other.ts', groups[1].ranges)).toBe('read other.ts:all');
  });

  it('Read tool reports the exact line range and full content (beyond the old 800-char preview)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req09-'));
    tempDirs.push(dir);
    const lines = Array.from({ length: 300 }, (_, i) => `const value${i + 1} = ${'x'.repeat(40)};`);
    await fs.writeFile(path.join(dir, 'big.ts'), lines.join('\n'), 'utf8');
    const read = createCodingTools(dir, Type).find((t) => t.name === 'Read')!;
    const res = await read.execute('r1', { file_path: 'big.ts', offset: 40, limit: 81 });
    const details = res.details as { startLine: number; endLine: number; totalLines: number; truncated: boolean; content: string };
    expect(details).toMatchObject({ startLine: 40, endLine: 120, totalLines: 300, truncated: false });
    expect(details.content.length).toBeGreaterThan(800);
    const parsed = parseNumberedLines(details.content);
    expect(parsed[0]).toEqual({ no: 40, text: lines[39] });
    expect(parsed[parsed.length - 1]).toEqual({ no: 120, text: lines[119] });
    // Content shown in the preview is exactly what the model received
    expect((res.content[0] as { text: string }).text.startsWith(details.content)).toBe(true);
  });
});
