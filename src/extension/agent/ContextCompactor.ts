import { COMPACTION_SUMMARY_TAG } from '../../shared/compaction.js';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import type { Api, AssistantMessage, ToolResultMessage, UserMessage } from '@mariozechner/pi-ai';
import type { CompactionNotice, ContextUsage } from '../../shared/types.js';

export interface CompactorModelMeta {
  id: string;
  api: Api;
  provider: string;
  contextWindow: number;
}

export type SemanticSummarizeFn = (
  transcript: string,
  focus: string | undefined,
  signal?: AbortSignal,
) => Promise<string>;

export interface ContextCompactorOptions {
  modelMeta: CompactorModelMeta;
  /** Upstream L2 trigger, when supplied for the active model. */
  autoCompactTokenLimit?: number;
  outputReserveTokens?: number;
  /** Fraction of contextWindow that triggers L1 rule-based pruning (default 0.65) */
  l1ThresholdRatio?: number;
  /** Fraction of contextWindow that triggers L2 LLM semantic summary (default 0.80) */
  l2ThresholdRatio?: number;
  /** Target fraction of contextWindow kept verbatim in recent tail after L2 (default 0.22) */
  keepTailRatio?: number;
  /** Minimum recent messages preserved verbatim during L1 pruning (default 8) */
  l1PreserveRecentCount?: number;
  /** Minimum recent messages preserved verbatim during L2 summary (default 4) */
  l2MinKeepMessages?: number;
  /** Estimated overhead for system prompt + tool definitions (default 2200) */
  fixedOverheadTokens?: number;
  /** Async LLM summarization callback; falls back to extractive summary on failure/omission */
  summarizeFn?: SemanticSummarizeFn;
  /** Optional listener notified whenever L1/L2 compaction runs */
  onCompacted?: (notice: CompactionNotice) => void;
}

export interface TokenEstimateResult {
  totalTokens: number;
  hasProviderUsage: boolean;
}

export interface L1PrunedEntry {
  index: number;
  content: ToolResultMessage['content'];
  savedTokens: number;
}

export interface L1PruneResult {
  messages: AgentMessage[];
  prunedCount: number;
  savedTokens: number;
  prunedEntries: L1PrunedEntry[];
}

export interface ManualCompactResult {
  messages: AgentMessage[];
  notice: CompactionNotice;
}


/**
 * Infers a realistic model context window size from the model ID.
 */
export function inferModelContextWindow(modelId: string): number {
  const lower = modelId.toLowerCase();
  if (
    lower.includes('gemini-1.5') ||
    lower.includes('gemini-2') ||
    lower.includes('gemini-3') ||
    lower.includes('gemini-4')
  ) {
    return 1_000_000;
  }
  if (lower.includes('gpt-5') || lower.includes('o3-pro')) {
    return 400_000;
  }
  if (
    lower.includes('claude-3') ||
    lower.includes('claude-4') ||
    lower.includes('claude-5') ||
    lower.includes('claude-sonnet') ||
    lower.includes('claude-opus') ||
    lower.includes('claude-haiku') ||
    /\bo[134](-|$)/.test(lower)
  ) {
    return 200_000;
  }
  if (
    lower.includes('gpt-4o') ||
    lower.includes('gpt-4-turbo') ||
    lower.includes('gpt-4.1') ||
    lower.includes('deepseek') ||
    lower.includes('qwen') ||
    lower.includes('llama-3') ||
    lower.includes('mistral-large') ||
    lower.includes('glm-4') ||
    lower.includes('kimi') ||
    lower.includes('minimax')
  ) {
    return 128_000;
  }
  if (lower.includes('gpt-4') || lower.includes('gpt-3.5')) {
    return 32_000;
  }
  return 200_000;
}

/**
 * Detects provider context-overflow error messages across Anthropic, OpenAI, and Gemini.
 */
export function isContextOverflowError(errorMessage?: string): boolean {
  if (!errorMessage) return false;
  const lower = errorMessage.toLowerCase();
  return (
    lower.includes('context_length_exceeded') ||
    lower.includes('maximum context length') ||
    lower.includes('prompt is too long') ||
    lower.includes('context window') ||
    lower.includes('exceeds the maximum number of tokens') ||
    lower.includes('input token count') ||
    lower.includes('too many tokens') ||
    lower.includes('request too large')
  );
}

/**
 * Bilingual-aware token estimator (accounts for CJK higher token density + code).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkCount += 1;
    }
  }
  const nonCjk = text.length - cjkCount;
  return Math.ceil(cjkCount * 0.72 + nonCjk / 3.6);
}

function extractMessageContentBlocks(msg: AgentMessage): Array<Record<string, unknown>> {
  if (!msg || typeof msg !== 'object' || !('content' in msg)) {
    return [];
  }
  const content = (msg as { content: unknown }).content;
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  if (Array.isArray(content)) {
    return content.filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object'));
  }
  return [];
}

/**
 * Estimates token consumption of a single Pi AgentMessage.
 */
export function estimateMessageTokens(msg: AgentMessage): number {
  if (!msg || typeof msg !== 'object') return 0;
  const blocks = extractMessageContentBlocks(msg);
  let tokens = 12; // role & structural overhead
  for (const block of blocks) {
    const type = block.type;
    if (type === 'text' && typeof block.text === 'string') {
      tokens += estimateTextTokens(block.text);
    } else if (type === 'thinking' && typeof block.thinking === 'string') {
      tokens += estimateTextTokens(block.thinking);
    } else if (type === 'toolCall') {
      const name = typeof block.name === 'string' ? block.name : '';
      let argsStr = '';
      try {
        argsStr = JSON.stringify(block.arguments ?? {});
      } catch {
        argsStr = '';
      }
      tokens += 16 + estimateTextTokens(name) + estimateTextTokens(argsStr);
    } else if (type === 'image') {
      tokens += 1024;
    } else {
      try {
        tokens += estimateTextTokens(JSON.stringify(block));
      } catch {
        tokens += 16;
      }
    }
  }
  return tokens;
}

// Retained assistant usage may describe the pre-compaction transcript. Count only
// the effective messages so the breakdown and total stay consistent after pruning.
export function describeContext(messages: AgentMessage[], window: number, overhead = 2_200): ContextUsage {
  const parts = { system: messages.length ? overhead : 0, summary: 0, user: 0, assistant: 0, tools: 0 };
  for (const message of messages) {
    const tokens = estimateMessageTokens(message);
    if (message?.role === 'assistant') parts.assistant += tokens;
    else if (message?.role === 'toolResult') parts.tools += tokens;
    else if (message?.role === 'user') {
      const first = extractMessageContentBlocks(message)[0]?.text;
      if (typeof first === 'string' && first.startsWith(COMPACTION_SUMMARY_TAG)) parts.summary += tokens;
      else parts.user += tokens;
    } else parts.system += tokens;
  }
  return { window, parts, total: Object.values(parts).reduce((sum, tokens) => sum + tokens, 0) };
}

function getAssistantReportedContextTokens(msg: AgentMessage): number {
  if (!msg || typeof msg !== 'object' || !('role' in msg) || msg.role !== 'assistant') {
    return 0;
  }
  const assistant = msg as AssistantMessage;
  if (!assistant.usage) return 0;
  const sumParts =
    (assistant.usage.input || 0) +
    (assistant.usage.cacheRead || 0) +
    (assistant.usage.cacheWrite || 0) +
    (assistant.usage.output || 0);
  return Math.max(assistant.usage.totalTokens || 0, sumParts);
}

/**
 * Estimates real context token occupancy by anchoring on the latest provider-reported
 * `AssistantMessage.usage` (including prompt cache tokens) and adding estimated delta
 * tokens for any messages appended afterwards, minus tokens already freed by L1 pruning.
 */
export function estimateContextTokens(
  messages: AgentMessage[],
  fixedOverheadTokens = 2_200,
  prunedTokensBeforeAnchor = 0,
): TokenEstimateResult {
  let estimatedFull = fixedOverheadTokens;
  for (const msg of messages) {
    estimatedFull += estimateMessageTokens(msg);
  }

  let anchorIdx = -1;
  let anchorTokens = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const reported = getAssistantReportedContextTokens(messages[i]);
    if (reported > 0) {
      anchorIdx = i;
      anchorTokens = reported;
      break;
    }
  }

  if (anchorIdx === -1) {
    return { totalTokens: estimatedFull, hasProviderUsage: false };
  }

  let deltaAfterAnchor = 0;
  for (let i = anchorIdx + 1; i < messages.length; i++) {
    deltaAfterAnchor += estimateMessageTokens(messages[i]);
  }

  const adjustedFromAnchor = Math.max(
    estimatedFull,
    Math.max(0, anchorTokens - prunedTokensBeforeAnchor) + deltaAfterAnchor,
  );
  // If L1 pruning removed tokens BEFORE the anchor, trust the pruned reduction while staying bounded
  const totalTokens =
    prunedTokensBeforeAnchor > 0
      ? Math.max(fixedOverheadTokens, anchorTokens - prunedTokensBeforeAnchor + deltaAfterAnchor)
      : adjustedFromAnchor;

  return {
    totalTokens: Math.round(totalTokens),
    hasProviderUsage: true,
  };
}

function getToolResultText(msg: ToolResultMessage): string {
  if (!Array.isArray(msg.content)) return '';
  return msg.content
    .filter((b): b is { type: 'text'; text: string } => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function compactReadOutput(text: string, filePath?: string): string {
  const lines = text.split(/\r?\n/);
  const head = lines.slice(0, 10).join('\n');
  const tail = lines.length > 16 ? `\n...\n${lines.slice(-3).join('\n')}` : '';
  const label = filePath ? ` (${filePath})` : '';
  return `${head}${tail}\n... [L1 compacted earlier Read output${label}: ${text.length} chars]`;
}

function compactSearchOutput(text: string, toolName: string): string {
  const lines = text.split(/\r?\n/);
  const head = lines.slice(0, 12).join('\n');
  return `${head}\n... [L1 compacted earlier ${toolName} output: ${lines.length} lines, ${text.length} chars]`;
}

function compactBashOutput(text: string, isError: boolean): string {
  const headLen = isError ? 320 : 240;
  const tailLen = isError ? 600 : 420;
  if (text.length <= headLen + tailLen + 80) {
    return text;
  }
  return `${text.slice(0, headLen)}\n... [L1 compacted earlier Bash output: ${text.length} chars] ...\n${text.slice(-tailLen)}`;
}

/**
 * L1 Rule-Based Pruning:
 * - Preserves recent messages verbatim (without breaking assistant/toolResult pairs).
 * - Deduplicates superseded Read calls to the exact same file_path.
 * - Compacts verbose earlier Read / Glob / Grep / Bash tool outputs while preserving errors & key lines.
 */
export function pruneToolOutputsL1(
  messages: AgentMessage[],
  options: { preserveRecentCount?: number; maxToolResultChars?: number } = {},
): L1PruneResult {
  const preserveRecentCount = options.preserveRecentCount ?? 8;
  const maxToolResultChars = options.maxToolResultChars ?? 1000;

  if (messages.length <= preserveRecentCount) {
    return { messages, prunedCount: 0, savedTokens: 0, prunedEntries: [] };
  }

  const cutoff = Math.max(0, messages.length - preserveRecentCount);

  // Build map of toolCallId -> { toolName, filePath } from assistant toolCall blocks
  const toolCallMeta = new Map<string, { toolName: string; filePath?: string; offset?: number }>();
  for (const msg of messages) {
    if (msg && typeof msg === 'object' && 'role' in msg && msg.role === 'assistant') {
      for (const block of extractMessageContentBlocks(msg)) {
        if (block.type === 'toolCall' && typeof block.id === 'string') {
          const args = (block.arguments && typeof block.arguments === 'object'
            ? block.arguments
            : {}) as Record<string, unknown>;
          const filePath =
            typeof args.file_path === 'string'
              ? args.file_path
              : typeof args.path === 'string'
                ? args.path
                : undefined;
          const offset = typeof args.offset === 'number' ? args.offset : undefined;
          toolCallMeta.set(block.id, {
            toolName: typeof block.name === 'string' ? block.name : '',
            filePath,
            offset,
          });
        }
      }
    }
  }

  // Track latest index where each Read (file_path + offset) appears so earlier duplicates can be superseded
  const latestReadIndex = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg && typeof msg === 'object' && 'role' in msg && msg.role === 'toolResult') {
      const tr = msg as ToolResultMessage;
      const meta = toolCallMeta.get(tr.toolCallId);
      if ((tr.toolName === 'Read' || meta?.toolName === 'Read') && meta?.filePath && !tr.isError) {
        const readKey = `${meta.filePath}::${meta.offset ?? 1}`;
        latestReadIndex.set(readKey, i);
      }
    }
  }

  let prunedCount = 0;
  let savedTokens = 0;
  const prunedEntries: L1PrunedEntry[] = [];

  const nextMessages = messages.map((msg, idx) => {
    if (idx >= cutoff) {
      return msg;
    }
    if (!msg || typeof msg !== 'object' || !('role' in msg) || msg.role !== 'toolResult') {
      return msg;
    }
    const tr = msg as ToolResultMessage;
    if (!Array.isArray(tr.content)) {
      return msg;
    }

    const meta = toolCallMeta.get(tr.toolCallId);
    const toolName = tr.toolName || meta?.toolName || 'Tool';
    const rawText = getToolResultText(tr);
    if (!rawText || rawText.includes('[L1 compacted') || rawText.includes('[L1 pruned:')) {
      return msg;
    }

    // Rule A: Superseded duplicate Read of the same file & offset
    if (toolName === 'Read' && meta?.filePath && !tr.isError) {
      const readKey = `${meta.filePath}::${meta.offset ?? 1}`;
      const latestIdx = latestReadIndex.get(readKey);
      if (latestIdx !== undefined && latestIdx > idx && rawText.length > 200) {
        const replacement = `[L1 pruned: superseded by later Read of ${meta.filePath} (${rawText.length} chars omitted)]`;
        const beforeTok = estimateTextTokens(rawText);
        const afterTok = estimateTextTokens(replacement);
        if (beforeTok > afterTok) {
          const deltaSaved = beforeTok - afterTok;
          const nextContent: ToolResultMessage['content'] = [{ type: 'text' as const, text: replacement }];
          savedTokens += deltaSaved;
          prunedCount += 1;
          prunedEntries.push({ index: idx, content: nextContent, savedTokens: deltaSaved });
          return {
            ...tr,
            content: nextContent,
          };
        }
      }
    }

    // Rule B: Verbose tool output pruning
    if (rawText.length <= maxToolResultChars) {
      return msg;
    }

    let compactedText: string;
    if (toolName === 'Read') {
      compactedText = compactReadOutput(rawText, meta?.filePath);
    } else if (toolName === 'Grep' || toolName === 'Glob') {
      compactedText = compactSearchOutput(rawText, toolName);
    } else if (toolName === 'Bash') {
      compactedText = compactBashOutput(rawText, Boolean(tr.isError));
    } else {
      compactedText = `${rawText.slice(0, 600)}\n... [L1 compacted earlier tool output: ${rawText.length} chars]`;
    }

    const beforeTok = estimateTextTokens(rawText);
    const afterTok = estimateTextTokens(compactedText);
    if (afterTok >= beforeTok) {
      return msg;
    }

    const deltaSaved = beforeTok - afterTok;
    savedTokens += deltaSaved;
    prunedCount += 1;
    const nonTextBlocks = tr.content.filter((b) => b.type !== 'text');
    const nextContent: ToolResultMessage['content'] = [
      { type: 'text' as const, text: compactedText },
      ...nonTextBlocks,
    ];
    prunedEntries.push({ index: idx, content: nextContent, savedTokens: deltaSaved });
    return {
      ...tr,
      content: nextContent,
    };
  });

  return {
    messages: nextMessages,
    prunedCount,
    savedTokens,
    prunedEntries,
  };
}

/**
 * Finds a clean split index `k` such that:
 * - `messages.slice(0, k)` will be summarized
 * - `messages.slice(k)` is preserved verbatim (~keepTargetTokens, at least minKeepMessages)
 * - NEVER splits an `assistant` message containing tool calls from its trailing `toolResult` messages!
 */
export function findSafeSplitIndex(
  messages: AgentMessage[],
  keepTargetTokens: number,
  minKeepMessages = 4,
): number {
  if (messages.length <= minKeepMessages) {
    return 0;
  }

  let accTokens = 0;
  let splitIdx = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const keptCount = messages.length - i;
    const msgTokens = estimateMessageTokens(messages[i]);
    if (keptCount > minKeepMessages && accTokens + msgTokens > keepTargetTokens) {
      break;
    }
    accTokens += msgTokens;
    splitIdx = i;
  }

  // Ensure splitIdx does not start on a toolResult (which would orphan its preceding assistant toolCall)
  while (
    splitIdx > 0 &&
    messages[splitIdx] &&
    typeof messages[splitIdx] === 'object' &&
    'role' in messages[splitIdx] &&
    messages[splitIdx].role === 'toolResult'
  ) {
    splitIdx -= 1;
  }

  // If moving backward pushed splitIdx all the way to 0 (e.g., giant single tool chain),
  // move forward past toolResults to find the earliest valid assistant/user boundary.
  if (splitIdx === 0 && messages.length > minKeepMessages) {
    for (let i = Math.max(1, messages.length - minKeepMessages); i < messages.length; i++) {
      const m = messages[i];
      if (m && typeof m === 'object' && 'role' in m && m.role !== 'toolResult') {
        splitIdx = i;
        break;
      }
    }
  }

  return splitIdx;
}

/**
 * Renders messages into a compact, readable transcript for LLM semantic summarization.
 */
export function serializeTranscriptForSummary(
  messages: AgentMessage[],
  maxChars = 60_000,
): string {
  const lines: string[] = [];
  let totalLen = 0;

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object' || !('role' in msg)) continue;
    let entry = '';

    if (msg.role === 'user') {
      const text = extractMessageContentBlocks(msg)
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text as string)
        .join('\n')
        .trim();
      if (text) {
        entry = `[USER]\n${text.slice(0, 2000)}`;
      }
    } else if (msg.role === 'assistant') {
      const parts: string[] = [];
      for (const block of extractMessageContentBlocks(msg)) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          parts.push(block.text.trim().slice(0, 1500));
        } else if (block.type === 'toolCall') {
          const name = typeof block.name === 'string' ? block.name : 'Tool';
          let argsPreview = '';
          try {
            argsPreview = JSON.stringify(block.arguments ?? {}).slice(0, 320);
          } catch {
            argsPreview = '';
          }
          parts.push(`-> ToolCall ${name}(${argsPreview})`);
        }
      }
      if (parts.length > 0) {
        entry = `[ASSISTANT]\n${parts.join('\n')}`;
      }
    } else if (msg.role === 'toolResult') {
      const tr = msg as ToolResultMessage;
      const text = getToolResultText(tr).trim();
      const status = tr.isError ? 'ERROR' : 'OK';
      const snippet = text.length > 480 ? `${text.slice(0, 300)} ... ${text.slice(-140)}` : text;
      entry = `[TOOL_RESULT ${tr.toolName} (${status})]\n${snippet}`;
    }

    if (!entry) continue;
    if (totalLen + entry.length > maxChars) {
      lines.push(`\n... [${messages.length - lines.length} additional earlier items truncated for summarizer input] ...`);
      break;
    }
    lines.push(entry);
    totalLen += entry.length + 2;
  }

  return lines.join('\n\n');
}

/**
 * Deterministic extractive fallback summary used if the LLM summarizer is unavailable or fails.
 */
export function buildExtractiveFallbackSummary(
  messages: AgentMessage[],
  focus?: string,
): string {
  const userGoals: string[] = [];
  const filesTouched = new Set<string>();
  const commandsRun: string[] = [];
  const recentErrors: string[] = [];
  const keyAssistantNotes: string[] = [];

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object' || !('role' in msg)) continue;
    if (msg.role === 'user') {
      const text = extractMessageContentBlocks(msg)
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => (b.text as string).trim())
        .join(' ')
        .trim();
      if (text && !text.startsWith(COMPACTION_SUMMARY_TAG)) {
        userGoals.push(text.slice(0, 240));
      }
    } else if (msg.role === 'assistant') {
      for (const block of extractMessageContentBlocks(msg)) {
        if (block.type === 'toolCall') {
          const name = typeof block.name === 'string' ? block.name : '';
          const args = (block.arguments && typeof block.arguments === 'object'
            ? block.arguments
            : {}) as Record<string, unknown>;
          if (typeof args.file_path === 'string') {
            filesTouched.add(`${name}: ${args.file_path}`);
          } else if (typeof args.path === 'string') {
            filesTouched.add(`${name}: ${args.path}`);
          }
          if (name === 'Bash' && typeof args.command === 'string') {
            commandsRun.push(args.command.slice(0, 120));
          }
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          const cleaned = block.text.trim();
          if (cleaned.length > 15 && !cleaned.startsWith('Understood.')) {
            keyAssistantNotes.push(cleaned.slice(0, 260));
          }
        }
      }
    } else if (msg.role === 'toolResult') {
      const tr = msg as ToolResultMessage;
      if (tr.isError) {
        const text = getToolResultText(tr).trim();
        if (text) {
          recentErrors.push(`${tr.toolName}: ${text.slice(0, 180)}`);
        }
      }
    }
  }

  const sections: string[] = [];
  if (focus?.trim()) {
    sections.push(`### Focus\n${focus.trim()}`);
  }
  if (userGoals.length > 0) {
    sections.push(
      `### User Goal & Prompts\n${userGoals
        .slice(-5)
        .map((g) => `- ${g}`)
        .join('\n')}`,
    );
  }
  if (filesTouched.size > 0) {
    sections.push(
      `### Files Inspected / Modified\n${Array.from(filesTouched)
        .slice(-20)
        .map((f) => `- ${f}`)
        .join('\n')}`,
    );
  }
  if (commandsRun.length > 0) {
    sections.push(
      `### Commands Executed\n${commandsRun
        .slice(-10)
        .map((c) => `- \`${c}\``)
        .join('\n')}`,
    );
  }
  if (recentErrors.length > 0) {
    sections.push(
      `### Errors Observed\n${recentErrors
        .slice(-6)
        .map((e) => `- ${e}`)
        .join('\n')}`,
    );
  }
  if (keyAssistantNotes.length > 0) {
    sections.push(
      `### Key Findings & Progress\n${keyAssistantNotes
        .slice(-5)
        .map((n) => `- ${n}`)
        .join('\n')}`,
    );
  }

  return sections.length > 0
    ? sections.join('\n\n')
    : 'Earlier conversation turns were compacted to preserve context window headroom.';
}

/**
 * Builds the system+user prompt used for L2 LLM semantic summarization.
 */
export function buildSummarizationPrompt(transcript: string, focus?: string): string {
  const focusClause = focus?.trim()
    ? `\nSpecial focus requested by user: ${focus.trim()}\n`
    : '';
  return [
    'Summarize the following coding-assistant conversation history into a concise, high-signal continuation handoff.',
    'Preserve exact file paths, symbol names, key architectural decisions, completed edits, test/build results, unresolved errors, and pending next steps.',
    'Omit raw file dumps, verbose logs, and redundant exploratory dead-ends.',
    focusClause,
    'Use these concise Markdown sections:',
    '1. User Goal & Constraints',
    '2. Completed Changes & Key Files',
    '3. Technical Findings & Decisions',
    '4. Current Status & Errors',
    '5. Pending Next Steps',
    '',
    'Conversation transcript:',
    transcript,
  ].join('\n');
}

function buildSummaryPrefixMessages(
  summaryText: string,
  keptMessages: AgentMessage[],
  modelMeta: CompactorModelMeta,
): AgentMessage[] {
  const now = Date.now();
  const summaryUserMsg: UserMessage = {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `${COMPACTION_SUMMARY_TAG}\nThe earlier portion of this conversation was compacted to stay within the model context window. Treat the following structured summary as authoritative prior context:\n\n${summaryText.trim()}`,
      },
    ],
    timestamp: now,
  };

  const firstKeptRole =
    keptMessages[0] && typeof keptMessages[0] === 'object' && 'role' in keptMessages[0]
      ? keptMessages[0].role
      : undefined;

  // If keptMessages starts with an assistant turn, a single summary user message preserves strict user->assistant alternation.
  if (firstKeptRole === 'assistant') {
    return [summaryUserMsg];
  }

  // Otherwise (empty tail or starts with user), pair with a lightweight assistant acknowledgment
  // so Anthropic / OpenAI / Gemini all receive clean alternating roles.
  const ackMsg: AssistantMessage = {
    role: 'assistant',
    content: [
      {
        type: 'text',
        text: 'Understood. I have absorbed the compacted conversation summary and will continue seamlessly from here.',
      },
    ],
    api: modelMeta.api,
    provider: modelMeta.provider,
    model: modelMeta.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: now + 1,
  };

  return [summaryUserMsg, ackMsg];
}

/**
 * Stateful tiered context compactor (L1 rule-based pruning -> L2 LLM semantic summary)
 * for automatic keep-alive during long multi-step turns and manual `/compact`.
 */
export class ContextCompactor {
  private readonly modelMeta: CompactorModelMeta;
  private readonly l1ThresholdTokens: number;
  private readonly l2ThresholdTokens: number;
  private readonly keepTailTokens: number;
  private readonly l1PreserveRecentCount: number;
  private readonly l2MinKeepMessages: number;
  private readonly fixedOverheadTokens: number;
  private readonly summarizeFn?: SemanticSummarizeFn;
  private readonly onCompacted?: (notice: CompactionNotice) => void;

  /** Number of raw messages already folded into `compactedPrefix` during this run */
  private compactedBoundary = 0;
  private compactedPrefix: AgentMessage[] = [];
  /**
   * Persisted L1-pruned tool results keyed by rawMessages index so subsequent turns
   * reuse the pruned view (keeping token estimates accurate, preserving prompt cache,
   * and avoiding redundant L1 pruning notices on every tool step).
   */
  private l1PrunedByRawIdx = new Map<
    number,
    { content: ToolResultMessage['content']; savedTokens: number; appliedAtRawLength: number }
  >();
  private lastSeenRawLength = 0;

  constructor(options: ContextCompactorOptions) {
    this.modelMeta = options.modelMeta;
    const cw = options.modelMeta.contextWindow > 0 ? options.modelMeta.contextWindow : 200_000;
    const l1Ratio = options.l1ThresholdRatio ?? 0.65;
    const l2Ratio = options.l2ThresholdRatio ?? 0.80;
    const keepRatio = options.keepTailRatio ?? 0.22;

    const limit = options.autoCompactTokenLimit;
    const overhead = options.fixedOverheadTokens ?? 2_200;
    // An upstream limit can refer to an extended window. Never let it consume
    // the output reserve or apply a threshold outside the active standard window.
    const reserve = Math.min(options.outputReserveTokens ?? 16_384, Math.floor(cw * 0.20));
    const safeLimit = cw - reserve - Math.ceil(cw * 0.02);
    this.l2ThresholdTokens = limit !== undefined && Number.isSafeInteger(limit) && limit > overhead && limit <= cw
      ? Math.min(limit, safeLimit) : Math.floor(cw * l2Ratio);
    this.l1ThresholdTokens = Math.min(Math.floor(cw * l1Ratio), this.l2ThresholdTokens);
    this.keepTailTokens = Math.min(Math.floor(cw * keepRatio), Math.floor(this.l2ThresholdTokens / 2));
    this.l1PreserveRecentCount = options.l1PreserveRecentCount ?? 8;
    this.l2MinKeepMessages = options.l2MinKeepMessages ?? 4;
    this.fixedOverheadTokens = overhead;
    this.summarizeFn = options.summarizeFn;
    this.onCompacted = options.onCompacted;
  }

  private mapEffectiveIdxToRawIdx(effectiveIdx: number): number {
    if (this.compactedBoundary > 0) {
      if (effectiveIdx < this.compactedPrefix.length) {
        return -1;
      }
      return this.compactedBoundary + (effectiveIdx - this.compactedPrefix.length);
    }
    return effectiveIdx;
  }

  private getUnreflectedL1SavingsBeforeAnchor(effective: AgentMessage[]): number {
    if (this.l1PrunedByRawIdx.size === 0) {
      return 0;
    }
    let anchorEffectiveIdx = -1;
    for (let i = effective.length - 1; i >= 0; i--) {
      if (getAssistantReportedContextTokens(effective[i]) > 0) {
        anchorEffectiveIdx = i;
        break;
      }
    }
    if (anchorEffectiveIdx === -1) {
      return 0;
    }
    const anchorRawIdx = this.mapEffectiveIdxToRawIdx(anchorEffectiveIdx);
    if (anchorRawIdx < 0) {
      return 0;
    }
    let saved = 0;
    for (const [rawIdx, entry] of this.l1PrunedByRawIdx.entries()) {
      // Only subtract L1 savings for messages that existed BEFORE the anchor AND were pruned AFTER it
      if (rawIdx < anchorRawIdx && anchorRawIdx < entry.appliedAtRawLength) {
        saved += entry.savedTokens;
      }
    }
    return saved;
  }

  private estimateEffectiveTokens(effective: AgentMessage[]): number {
    const unreflectedSaved = this.getUnreflectedL1SavingsBeforeAnchor(effective);
    const fromAnchor = estimateContextTokens(effective, this.fixedOverheadTokens, unreflectedSaved);
    const direct =
      this.fixedOverheadTokens + effective.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    return Math.max(fromAnchor.totalTokens, direct);
  }

  /**
   * Returns the effective (already-compacted) view of raw Pi Agent messages,
   * suitable for persisting cleanly into SessionManager at the end of a turn.
   */
  getEffectiveMessages(rawMessages: AgentMessage[]): AgentMessage[] {
    const base =
      this.compactedBoundary > 0 && rawMessages.length >= this.compactedBoundary
        ? [...this.compactedPrefix, ...rawMessages.slice(this.compactedBoundary)]
        : rawMessages;

    if (this.l1PrunedByRawIdx.size === 0) {
      return base;
    }

    let changed = false;
    const applied = base.map((msg, effectiveIdx) => {
      if (!msg || typeof msg !== 'object' || !('role' in msg) || msg.role !== 'toolResult') {
        return msg;
      }
      const rawIdx = this.mapEffectiveIdxToRawIdx(effectiveIdx);
      if (rawIdx < 0) {
        return msg;
      }
      const entry = this.l1PrunedByRawIdx.get(rawIdx);
      if (!entry) {
        return msg;
      }
      changed = true;
      return {
        ...(msg as ToolResultMessage),
        content: entry.content,
      };
    });

    return changed ? applied : base;
  }

  /**
   * Hook for Pi Agent `transformContext`.
   * Evaluates real token occupancy and triggers L1 pruning or L2 semantic summary as needed.
   */
  async transformContext(
    rawMessages: AgentMessage[],
    signal?: AbortSignal,
  ): Promise<AgentMessage[]> {
    if (rawMessages.length < this.lastSeenRawLength) {
      this.l1PrunedByRawIdx.clear();
    }
    this.lastSeenRawLength = rawMessages.length;

    const effective = this.getEffectiveMessages(rawMessages);
    const initialTokens = this.estimateEffectiveTokens(effective);

    if (initialTokens < this.l1ThresholdTokens) {
      return effective;
    }

    // Tier L1: Rule-based pruning of redundant earlier tool outputs
    const l1 = pruneToolOutputsL1(effective, {
      preserveRecentCount: this.l1PreserveRecentCount,
    });
    for (const entry of l1.prunedEntries) {
      const rawIdx = this.mapEffectiveIdxToRawIdx(entry.index);
      if (rawIdx >= 0) {
        this.l1PrunedByRawIdx.set(rawIdx, {
          content: entry.content,
          savedTokens: entry.savedTokens,
          appliedAtRawLength: rawMessages.length,
        });
      }
    }

    const afterL1Tokens = this.estimateEffectiveTokens(l1.messages);

    if (afterL1Tokens < this.l2ThresholdTokens) {
      if (l1.prunedCount > 0 && afterL1Tokens < initialTokens) {
        this.onCompacted?.({
          level: 'L1',
          beforeTokens: initialTokens,
          afterTokens: afterL1Tokens,
          compactedMessagesCount: l1.prunedCount,
          timestamp: Date.now(),
        });
      }
      return l1.messages;
    }

    // Tier L2: LLM Semantic Summary compaction
    return this.runL2Compaction(rawMessages, l1.messages, initialTokens, undefined, signal);
  }

  /**
   * Forces an immediate L2 compaction (used for manual `/compact` or Context Overflow recovery).
   */
  async compactNow(
    rawMessages: AgentMessage[],
    options: { focus?: string; level?: 'L2' | 'manual'; keepMessages?: number } = {},
    signal?: AbortSignal,
  ): Promise<ManualCompactResult | null> {
    const effective = this.getEffectiveMessages(rawMessages);
    if (effective.length < 2) {
      return null;
    }

    const beforeTokens = this.estimateEffectiveTokens(effective);
    const l1 = pruneToolOutputsL1(effective, {
      preserveRecentCount: options.keepMessages ?? 2,
    });

    const keepMin = options.keepMessages ?? (options.level === 'manual' ? 2 : this.l2MinKeepMessages);
    let splitIdx = findSafeSplitIndex(
      l1.messages,
      options.level === 'manual' ? Math.floor(this.keepTailTokens * 0.5) : this.keepTailTokens,
      keepMin,
    );
    // For manual `/compact` on short-to-medium sessions, compact everything if splitIdx === 0
    if (splitIdx === 0 && options.level === 'manual') {
      splitIdx = l1.messages.length;
    }
    if (splitIdx === 0) {
      return null;
    }

    const toSummarize = l1.messages.slice(0, splitIdx);
    const kept = l1.messages.slice(splitIdx);
    const summaryText = await this.generateSummary(toSummarize, options.focus, signal);
    const prefix = buildSummaryPrefixMessages(summaryText, kept, this.modelMeta);
    const compacted = [...prefix, ...kept];

    // Advance boundary in rawMessages coordinates
    const prefixLenBefore = this.compactedPrefix.length;
    const rawDelta = Math.max(0, splitIdx - prefixLenBefore);
    this.compactedBoundary =
      this.compactedBoundary > 0
        ? Math.min(rawMessages.length, this.compactedBoundary + rawDelta)
        : Math.min(rawMessages.length, splitIdx);
    this.compactedPrefix = prefix;
    this.l1PrunedByRawIdx.clear();
    this.lastSeenRawLength = 0;

    const afterTokens = estimateContextTokens(compacted, this.fixedOverheadTokens).totalTokens;
    const notice: CompactionNotice = {
      level: options.level ?? 'manual',
      beforeTokens,
      afterTokens,
      compactedMessagesCount: toSummarize.length,
      summaryPreview: summaryText.slice(0, 480),
      timestamp: Date.now(),
    };
    this.onCompacted?.(notice);

    return { messages: compacted, notice };
  }

  private async runL2Compaction(
    rawMessages: AgentMessage[],
    l1Messages: AgentMessage[],
    beforeTokens: number,
    focus: string | undefined,
    signal?: AbortSignal,
  ): Promise<AgentMessage[]> {
    let splitIdx = findSafeSplitIndex(l1Messages, this.keepTailTokens, this.l2MinKeepMessages);
    if (splitIdx === 0 && l1Messages.length >= 2) {
      // Emergency split: fold all but the last non-toolResult turn so we never overflow
      for (let i = l1Messages.length - 1; i >= 1; i--) {
        const m = l1Messages[i];
        if (m && typeof m === 'object' && 'role' in m && m.role !== 'toolResult') {
          splitIdx = i;
          break;
        }
      }
      if (splitIdx === 0) {
        splitIdx = l1Messages.length;
      }
    }

    if (splitIdx === 0) {
      return l1Messages;
    }

    const toSummarize = l1Messages.slice(0, splitIdx);
    const kept = l1Messages.slice(splitIdx);
    const summaryText = await this.generateSummary(toSummarize, focus, signal);
    const prefix = buildSummaryPrefixMessages(summaryText, kept, this.modelMeta);
    const compacted = [...prefix, ...kept];

    // Map splitIdx back into rawMessages coordinates so subsequent turns reuse compactedPrefix cleanly
    const prevPrefixLen = this.compactedPrefix.length;
    if (this.compactedBoundary > 0) {
      const consumedFromTail = Math.max(0, splitIdx - prevPrefixLen);
      this.compactedBoundary = Math.min(rawMessages.length, this.compactedBoundary + consumedFromTail);
    } else {
      this.compactedBoundary = Math.min(rawMessages.length, splitIdx);
    }
    this.compactedPrefix = prefix;
    for (const rawIdx of this.l1PrunedByRawIdx.keys()) {
      if (rawIdx < this.compactedBoundary) {
        this.l1PrunedByRawIdx.delete(rawIdx);
      }
    }

    const afterTokens = estimateContextTokens(compacted, this.fixedOverheadTokens).totalTokens;
    this.onCompacted?.({
      level: 'L2',
      beforeTokens,
      afterTokens,
      compactedMessagesCount: toSummarize.length,
      summaryPreview: summaryText.slice(0, 480),
      timestamp: Date.now(),
    });

    return compacted;
  }

  private async generateSummary(
    messagesToSummarize: AgentMessage[],
    focus: string | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    const transcript = serializeTranscriptForSummary(messagesToSummarize);
    if (this.summarizeFn && !signal?.aborted) {
      try {
        const generated = (await this.summarizeFn(transcript, focus, signal)).trim();
        if (generated.length >= 20) {
          return generated;
        }
      } catch {
        // Fall through cleanly to deterministic extractive summary
      }
    }
    return buildExtractiveFallbackSummary(messagesToSummarize, focus);
  }
}

/**
 * Backwards-compatible lightweight L1 compaction helper for existing callers/tests.
 */
export function compactAgentMessages(
  messages: AgentMessage[],
  maxTotalChars = 240_000,
  preserveRecentCount = 10,
): AgentMessage[] {
  let totalChars = 0;
  for (const msg of messages) {
    totalChars += JSON.stringify(msg).length;
  }
  if (totalChars <= maxTotalChars || messages.length <= preserveRecentCount) {
    return messages;
  }

  const cutoff = messages.length - preserveRecentCount;
  return messages.map((msg, idx) => {
    if (idx >= cutoff) {
      return msg;
    }
    if (msg && typeof msg === 'object' && 'role' in msg && msg.role === 'toolResult') {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const compactedContent = content.map((block) => {
        if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 1200) {
          return {
            ...block,
            text: `${block.text.slice(0, 800)}\n... [compacted earlier tool output: ${block.text.length} chars]`,
          };
        }
        return block;
      });
      return {
        ...msg,
        content: compactedContent,
      };
    }
    return msg;
  });
}
