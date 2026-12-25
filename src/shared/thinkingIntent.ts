import type { Locale, ReasoningEffort, ToolCallState } from './types.js';

export const PLAN_TOOL_NAMES = new Set(['TodoWrite', 'UpdatePlan']);

/**
 * Infers whether a model ID supports native reasoning/extended thinking.
 */
export function inferSupportsReasoning(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return (
    lower.includes('thinking') ||
    lower.includes('reasoner') ||
    lower.includes('deepseek-r1') ||
    lower.includes('qwq') ||
    lower.includes('qwen3') ||
    /\bo[134](-|$)/.test(lower) ||
    lower.includes('gpt-5') ||
    lower.includes('claude-3-7') ||
    lower.includes('claude-3.7') ||
    lower.includes('claude-sonnet-4') ||
    lower.includes('claude-opus-4') ||
    lower.includes('claude-haiku-4') ||
    lower.includes('claude-4') ||
    lower.includes('claude-sonnet-5') ||
    lower.includes('claude-opus-5') ||
    lower.includes('claude-5') ||
    lower.includes('gemini-2.5') ||
    lower.includes('gemini-3') ||
    lower.includes('gemini-4')
  );
}

/**
 * Maps user ReasoningEffort preference to the concrete Pi Agent thinkingLevel
 * based on whether the target model supports native reasoning.
 */
export function resolveThinkingLevel(
  modelId: string,
  effort: ReasoningEffort,
  modelSupportsReasoning?: boolean,
): ReasoningEffort {
  if (effort === 'off') {
    return 'off';
  }
  const supported = modelSupportsReasoning ?? inferSupportsReasoning(modelId);
  if (!supported) {
    return 'off';
  }
  return effort;
}

function basenameOf(raw: string): string {
  const clean = raw.replace(/\\/g, '/').trim();
  const parts = clean.split('/').filter(Boolean);
  return parts[parts.length - 1] || clean;
}

function getFileTarget(tool: ToolCallState): string {
  const input = tool.input || {};
  if (typeof input.file_path === 'string' && input.file_path.trim()) {
    return basenameOf(input.file_path);
  }
  if (typeof input.path === 'string' && input.path.trim()) {
    return basenameOf(input.path);
  }
  return '';
}

function summarizeToolBreakdown(tools: ToolCallState[]): {
  editFiles: string[];
  readFiles: string[];
  searchCount: number;
  cmdCount: number;
  otherCount: number;
} {
  const editSet = new Set<string>();
  const readSet = new Set<string>();
  let editUnnamed = 0;
  let readUnnamed = 0;
  let searchCount = 0;
  let cmdCount = 0;
  let otherCount = 0;

  for (const tool of tools) {
    if (PLAN_TOOL_NAMES.has(tool.toolName)) continue;
    if (tool.toolName === 'Edit' || tool.toolName === 'MultiEdit' || tool.toolName === 'Write') {
      const f = getFileTarget(tool);
      if (f) editSet.add(f);
      else editUnnamed += 1;
    } else if (tool.toolName === 'Read') {
      const f = getFileTarget(tool);
      if (f) readSet.add(f);
      else readUnnamed += 1;
    } else if (tool.toolName === 'Glob' || tool.toolName === 'Grep') {
      searchCount += 1;
    } else if (tool.toolName === 'Bash') {
      cmdCount += 1;
    } else {
      otherCount += 1;
    }
  }

  const editFiles = [...editSet];
  for (let i = 0; i < editUnnamed; i++) editFiles.push('');
  const readFiles = [...readSet];
  for (let i = 0; i < readUnnamed; i++) readFiles.push('');

  return { editFiles, readFiles, searchCount, cmdCount, otherCount };
}

/**
 * Extracts a concise 1-line headline from raw model thinking text when no tools follow.
 */
export function extractHeadlineFromThinking(thinkingText: string, maxLen = 58): string {
  if (!thinkingText) return '';
  const lines = thinkingText
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s#>*\-•]+/, '').trim())
    .filter((l) => l.length >= 6);

  const fillerRe = /^(okay|ok|hmm|let me|let's|alright|sure|好的|嗯|让我|我来|首先)[,，.。:\s]*$/i;
  for (const line of lines) {
    if (fillerRe.test(line)) continue;
    // Take first sentence
    const firstSentence = line.split(/(?<=[.!?。！？])\s+/)[0] || line;
    const cleaned = firstSentence.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 4) continue;
    return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
  }
  return '';
}

/**
 * Produces a concise single-line summary hint appended to a collapsed thinking block,
 * e.g. `拟修改 2 个文件` / `Planning to edit 2 files`.
 */
export function summarizeThinkingActionHint(
  thinkingText: string,
  followingTools: ToolCallState[],
  locale: Locale,
): string {
  const actionable = followingTools.filter((t) => !PLAN_TOOL_NAMES.has(t.toolName));
  if (actionable.length > 0) {
    const { editFiles, readFiles, searchCount, cmdCount, otherCount } =
      summarizeToolBreakdown(actionable);
    const parts: string[] = [];

    if (locale === 'zh-CN') {
      if (editFiles.length > 0) parts.push(`拟修改 ${editFiles.length} 个文件`);
      if (readFiles.length > 0) parts.push(`拟读取 ${readFiles.length} 个文件`);
      if (searchCount > 0) parts.push(`搜索 ${searchCount} 次`);
      if (cmdCount > 0) parts.push(`执行 ${cmdCount} 次命令`);
      if (otherCount > 0) parts.push(`调用 ${otherCount} 项工具`);
      if (parts.length > 0) return parts.join('、');
    } else {
      if (editFiles.length > 0) {
        parts.push(
          editFiles.length === 1 ? 'Planning to edit 1 file' : `Planning to edit ${editFiles.length} files`,
        );
      }
      if (readFiles.length > 0) {
        parts.push(readFiles.length === 1 ? 'read 1 file' : `read ${readFiles.length} files`);
      }
      if (searchCount > 0) {
        parts.push(searchCount === 1 ? '1 search' : `${searchCount} searches`);
      }
      if (cmdCount > 0) {
        parts.push(cmdCount === 1 ? '1 command' : `${cmdCount} commands`);
      }
      if (otherCount > 0) {
        parts.push(`${otherCount} actions`);
      }
      if (parts.length > 0) {
        const joined = parts.join(', ');
        return joined.charAt(0).toUpperCase() + joined.slice(1);
      }
    }
  }

  return extractHeadlineFromThinking(thinkingText);
}

/**
 * Synthesizes a guaranteed pre-action intent explanation above a tool call or trajectory
 * whenever the model emitted bare tool calls without preceding natural-language text.
 */
export function synthesizePreToolIntent(
  tools: ToolCallState[],
  precedingThinking: string | undefined,
  locale: Locale,
): string {
  const actionable = tools.filter((t) => !PLAN_TOOL_NAMES.has(t.toolName));
  if (actionable.length === 0) return '';

  // Single tool call: generate a clear, specific pre-action sentence
  if (actionable.length === 1) {
    const tool = actionable[0];
    const input = tool.input || {};
    const file = getFileTarget(tool);

    if (tool.toolName === 'Read') {
      if (locale === 'zh-CN') {
        return file ? `准备读取 ${file} 以了解当前实现细节。` : '准备读取相关文件以了解上下文。';
      }
      return file ? `Reading ${file} to inspect the current implementation.` : 'Reading file to inspect context.';
    }
    if (tool.toolName === 'Edit' || tool.toolName === 'MultiEdit') {
      if (locale === 'zh-CN') {
        return file ? `准备编辑 ${file} 以应用代码变更。` : '准备修改目标文件以应用变更。';
      }
      return file ? `Editing ${file} to apply the planned changes.` : 'Editing file to apply changes.';
    }
    if (tool.toolName === 'Write') {
      if (locale === 'zh-CN') {
        return file ? `准备写入文件 ${file}。` : '准备创建或更新目标文件。';
      }
      return file ? `Writing ${file}.` : 'Writing target file.';
    }
    if (tool.toolName === 'Bash') {
      const rawCmd = typeof input.command === 'string' ? input.command.replace(/\s+/g, ' ').trim() : '';
      const shortCmd = rawCmd.length > 48 ? `${rawCmd.slice(0, 48)}…` : rawCmd;
      if (locale === 'zh-CN') {
        return shortCmd ? `准备执行终端命令 \`${shortCmd}\` 进行检查或验证。` : '准备执行终端命令。';
      }
      return shortCmd ? `Running command \`${shortCmd}\` to inspect or verify.` : 'Running shell command.';
    }
    if (tool.toolName === 'Grep' || tool.toolName === 'Glob') {
      const pattern = typeof input.pattern === 'string' ? input.pattern.trim() : '';
      if (locale === 'zh-CN') {
        return pattern ? `准备在工作区检索 "${pattern}" 以定位相关代码。` : '准备检索工作区文件。';
      }
      return pattern ? `Searching the workspace for "${pattern}" to locate relevant code.` : 'Searching workspace files.';
    }
    if (locale === 'zh-CN') {
      return `准备调用 ${tool.toolName} 执行下一步操作。`;
    }
    return `Invoking ${tool.toolName} for the next step.`;
  }

  // Multi-tool batch / trajectory: summarize planned operations cleanly
  const { editFiles, readFiles, searchCount, cmdCount, otherCount } =
    summarizeToolBreakdown(actionable);
  const details: string[] = [];

  if (locale === 'zh-CN') {
    if (readFiles.length > 0) details.push(`读取 ${readFiles.length} 个文件`);
    if (searchCount > 0) details.push(`搜索 ${searchCount} 次`);
    if (editFiles.length > 0) details.push(`修改 ${editFiles.length} 个文件`);
    if (cmdCount > 0) details.push(`运行 ${cmdCount} 次命令`);
    if (otherCount > 0) details.push(`执行 ${otherCount} 项操作`);
    const summary = details.join('、');
    return summary
      ? `准备依次执行 ${actionable.length} 步操作（${summary}）。`
      : `准备依次执行 ${actionable.length} 步工具调用。`;
  }

  if (readFiles.length > 0) details.push(readFiles.length === 1 ? '1 read' : `${readFiles.length} reads`);
  if (searchCount > 0) details.push(searchCount === 1 ? '1 search' : `${searchCount} searches`);
  if (editFiles.length > 0) details.push(editFiles.length === 1 ? '1 edit' : `${editFiles.length} edits`);
  if (cmdCount > 0) details.push(cmdCount === 1 ? '1 command' : `${cmdCount} commands`);
  if (otherCount > 0) details.push(`${otherCount} actions`);

  const summary = details.join(', ');
  if (summary) {
    return `Executing ${actionable.length} planned steps (${summary}).`;
  }

  const fromThinking = precedingThinking ? extractHeadlineFromThinking(precedingThinking, 80) : '';
  return fromThinking || `Executing ${actionable.length} tool steps.`;
}
