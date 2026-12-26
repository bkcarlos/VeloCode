import { basenameOf } from './codeRef.js';

interface ToolLabelInput {
  toolName: string;
  input: Record<string, unknown>;
}

/** Full paths are retained for hover titles; compact labels only use basenames. */
export function toolFilePaths(tool: ToolLabelInput): string[] {
  const input = tool.input || {};
  if (tool.toolName === 'MultiEdit' && Array.isArray(input.files)) {
    const paths = input.files
      .map((f: unknown) => f && typeof f === 'object' && 'file_path' in f && typeof f.file_path === 'string' ? f.file_path : '')
      .filter(Boolean);
    if (paths.length) return paths;
  }
  const path = typeof input.file_path === 'string' ? input.file_path : input.path;
  return typeof path === 'string' && path ? [path] : [];
}

export function toolFileLabel(tool: ToolLabelInput): string {
  return toolFilePaths(tool).map(basenameOf).join(', ');
}

/** Only a read's line range belongs after the primary target, never a directory. */
export function toolSecondaryLabel(tool: ToolLabelInput): string {
  if (tool.toolName !== 'Read') return '';
  const input = tool.input || {};
  const offset = typeof input.offset === 'number' ? input.offset : undefined;
  const limit = typeof input.limit === 'number' ? input.limit : undefined;
  return offset && limit ? `L${offset}-${offset + limit - 1}` : offset ? `L${offset}+` : '';
}
