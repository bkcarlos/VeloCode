/**
 * REQ-09: compact `read file:range` labels with same-file aggregation.
 */

export interface ReadRangeInfo {
  toolUseId: string;
  start: number;
  end?: number;
  isAll: boolean;
  truncated: boolean;
  running: boolean;
  label: string;
}

interface ReadLikeTool {
  toolUseId: string;
  toolName: string;
  status: string;
  input: Record<string, unknown>;
  readMeta?: { startLine: number; endLine: number; totalLines: number; truncated: boolean };
}

export function readFilePathOf(tool: ReadLikeTool): string {
  const p = tool.input?.file_path ?? tool.input?.path;
  return typeof p === 'string' ? p.replace(/\\/g, '/') : '';
}

export function readRangeOf(tool: ReadLikeTool): ReadRangeInfo {
  const running = tool.status === 'running';
  const meta = tool.readMeta;
  if (meta) {
    const isAll = !running && meta.startLine <= 1 && meta.endLine >= meta.totalLines && !meta.truncated;
    return {
      toolUseId: tool.toolUseId,
      start: meta.startLine,
      end: meta.endLine,
      isAll,
      truncated: meta.truncated,
      running,
      label: isAll ? 'all' : meta.startLine === meta.endLine ? `${meta.startLine}` : `${meta.startLine}-${meta.endLine}`,
    };
  }
  const offset = typeof tool.input?.offset === 'number' ? Math.max(1, Math.floor(tool.input.offset)) : 1;
  const limit = typeof tool.input?.limit === 'number' ? Math.max(1, Math.floor(tool.input.limit)) : undefined;
  const end = limit ? offset + limit - 1 : undefined;
  return {
    toolUseId: tool.toolUseId,
    start: offset,
    end,
    isAll: offset === 1 && !limit,
    truncated: false,
    running,
    label: end ? `${offset}-${end}` : offset === 1 ? '…' : `${offset}+`,
  };
}

/** Groups Read tools by file (in first-seen order) with deduplicated, sorted ranges. */
export function groupReadsByFile<T extends ReadLikeTool>(tools: T[]): Array<{ filePath: string; tools: T[]; ranges: ReadRangeInfo[] }> {
  const groups = new Map<string, { filePath: string; tools: T[]; ranges: ReadRangeInfo[] }>();
  for (const tool of tools) {
    if (tool.toolName !== 'Read') continue;
    const fp = readFilePathOf(tool);
    const g = groups.get(fp) ?? { filePath: fp, tools: [], ranges: [] };
    g.tools.push(tool);
    const r = readRangeOf(tool);
    if (!g.ranges.some((x) => x.label === r.label)) g.ranges.push(r);
    groups.set(fp, g);
  }
  for (const g of groups.values()) {
    if (g.ranges.some((r) => r.isAll)) {
      g.ranges = [g.ranges.find((r) => r.isAll)!];
    } else {
      g.ranges.sort((a, b) => a.start - b.start);
    }
  }
  return Array.from(groups.values());
}

/** `read auth.ts:1-50, 180-240` */
export function formatReadLabel(fileName: string, ranges: ReadRangeInfo[]): string {
  return `read ${fileName}:${ranges.map((r) => r.label).join(', ')}`;
}

/** Parses Read output lines (`  42 | code`) into number/text pairs; other lines are markers. */
export function parseNumberedLines(content: string): Array<{ no?: number; text: string }> {
  return content.split('\n').map((line) => {
    const m = line.match(/^\s*(\d+) \| ?(.*)$/);
    return m ? { no: Number(m[1]), text: m[2] } : { text: line };
  });
}
