import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { Agent, AgentEvent, AgentMessage } from '@mariozechner/pi-agent-core';
import type { Api, AssistantMessage, Model } from '@mariozechner/pi-ai';
import type {
  ApprovalDecision,
  AttachedContext,
  ChatMessage,
  FileChangeRecord,
  MessageSegment,
  ModelProfile,
  PendingApproval,
  ProtocolType,
  TokenUsageSummary,
  ToolCallState,
} from '../../shared/types.js';
import type { ExtensionEventMessage } from '../../shared/protocol.js';
import type { ProfileManager } from '../auth/ProfileManager.js';
import type { IdeContextService } from '../ide/IdeContextService.js';
import type { SessionManager } from '../session/SessionManager.js';
import { runWithDirectFetch } from '../utils/httpClient.js';
import type { Logger } from '../utils/Logger.js';
import {
  normalizeAnthropicBaseUrl,
  normalizeGoogleGeminiBaseUrl,
  normalizeOpenAiBaseUrl,
} from '../utils/urlNormalize.js';
import { extractTargetFilePath, PolicyEngine } from './PolicyEngine.js';
import type { SnapshotManager } from './SnapshotManager.js';
import { createCodingTools } from './tools.js';

type PiAgentCoreModule = typeof import('@mariozechner/pi-agent-core');
type PiAiModule = typeof import('@mariozechner/pi-ai');

// Preserve native ESM import() in esbuild CJS output so ESM-only Pi SDK packages load cleanly.
const dynamicImport = new Function('specifier', 'return import(specifier)') as <T>(
  specifier: string,
) => Promise<T>;

let cachedPiModules: { core: PiAgentCoreModule; ai: PiAiModule } | null = null;
async function loadPiModules(): Promise<{ core: PiAgentCoreModule; ai: PiAiModule }> {
  if (!cachedPiModules) {
    const [core, ai] = await Promise.all([
      dynamicImport<PiAgentCoreModule>('@mariozechner/pi-agent-core'),
      dynamicImport<PiAiModule>('@mariozechner/pi-ai'),
    ]);
    cachedPiModules = { core, ai };
  }
  return cachedPiModules;
}

const FILE_MUTATING_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SUPPORTED_PROTOCOLS = new Set<ProtocolType>([
  'anthropic',
  'openai-chat',
  'openai-responses',
  'google-gemini',
]);

interface PendingApprovalEntry {
  requestId: string;
  toolName: string;
  matchedRule?: string;
  resolve: (decision: ApprovalDecision) => void;
}

function getHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function inferSupportsReasoning(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return (
    lower.includes('thinking') ||
    lower.includes('reasoner') ||
    lower.includes('deepseek-r1') ||
    /\bo[134](-|$)/.test(lower) ||
    lower.includes('claude-3-7') ||
    lower.includes('claude-sonnet-4') ||
    lower.includes('claude-opus-4') ||
    lower.includes('claude-sonnet-5') ||
    lower.includes('claude-opus-5') ||
    lower.includes('gemini-2.5') ||
    lower.includes('gemini-3') ||
    lower.includes('gemini-4')
  );
}

/**
 * Maps a VeloCode ModelProfile into a Pi AI Model calling the configured upstream directly
 * over VeloCode's scoped Direct-TLS transport (`directFetch`).
 */
export function buildPiModel(profile: ModelProfile): Model<Api> {
  const host = getHostname(profile.baseUrl);
  const common = {
    id: profile.modelId,
    name: profile.modelId,
    reasoning: inferSupportsReasoning(profile.modelId),
    input: ['text', 'image'] as ('text' | 'image')[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
    headers: profile.customHeaders ? { ...profile.customHeaders } : undefined,
  };

  switch (profile.protocol) {
    case 'openai-chat': {
      const isOfficialOpenAi = host === 'api.openai.com';
      return {
        ...common,
        api: 'openai-completions',
        provider: 'openai',
        baseUrl: normalizeOpenAiBaseUrl(profile.baseUrl),
        compat: isOfficialOpenAi
          ? undefined
          : {
              supportsStore: false,
              supportsDeveloperRole: false,
              supportsReasoningEffort: false,
              supportsUsageInStreaming: true,
              maxTokensField: 'max_tokens',
              supportsStrictMode: false,
              supportsLongCacheRetention: false,
            },
      };
    }

    case 'openai-responses': {
      const isOfficialOpenAi = host === 'api.openai.com';
      return {
        ...common,
        api: 'openai-responses',
        provider: 'openai',
        baseUrl: normalizeOpenAiBaseUrl(profile.baseUrl),
        compat: isOfficialOpenAi
          ? undefined
          : {
              sendSessionIdHeader: false,
              supportsLongCacheRetention: false,
            },
      };
    }

    case 'google-gemini': {
      return {
        ...common,
        api: 'google-generative-ai',
        provider: 'google',
        baseUrl: normalizeGoogleGeminiBaseUrl(profile.baseUrl),
      };
    }

    case 'anthropic':
    default: {
      const isOfficialAnthropic = host === 'api.anthropic.com';
      return {
        ...common,
        api: 'anthropic-messages',
        provider: 'anthropic',
        baseUrl: normalizeAnthropicBaseUrl(profile.baseUrl),
        compat: isOfficialAnthropic
          ? undefined
          : {
              supportsEagerToolInputStreaming: false,
              supportsLongCacheRetention: false,
            },
      };
    }
  }
}

/**
 * Lightweight context compaction hook for Pi Agent's `transformContext`.
 * Keeps the most recent turns verbatim while trimming oversized tool outputs from older turns.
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

function buildSystemPrompt(cwd: string): string {
  return [
    'You are VeloCode, an expert AI coding assistant running inside VS Code.',
    `Workspace root: ${cwd}`,
    `Platform: ${process.platform} (${process.arch})`,
    '',
    'Available tools: Read, Write, Edit, Glob, Grep, Bash.',
    'Guidelines:',
    '- Inspect relevant files with Read/Glob/Grep before proposing or making changes.',
    '- Prefer Edit for targeted modifications to existing files; use Write for new files.',
    '- Keep explanations concise, accurate, and formatted cleanly in Markdown.',
    '- Respond in the same language as the user.',
  ].join('\n');
}

function extractResultText(result: unknown): string {
  if (result === undefined || result === null) {
    return '';
  }
  if (typeof result === 'string') {
    return result;
  }
  if (typeof result === 'object' && 'content' in result && Array.isArray((result as { content: unknown }).content)) {
    const blocks = (result as { content: Array<Record<string, unknown>> }).content;
    const text = blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('\n');
    if (text) {
      return text;
    }
  }
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

function summarizeToolResult(result: unknown): string {
  const text = extractResultText(result);
  return text.length > 800 ? `${text.slice(0, 800)}\n... [truncated]` : text;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export class AgentRunner {
  private running = false;
  private activeAgent: Agent | null = null;
  private abortedByUser = false;
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly emitEvent: (event: ExtensionEventMessage) => void;

  constructor(
    private readonly profileManager: ProfileManager,
    private readonly policyEngine: PolicyEngine,
    private readonly snapshotManager: SnapshotManager,
    private readonly sessionManager: SessionManager,
    private readonly ideContextService: IdeContextService,
    private readonly logger: Logger,
    emitEvent: (event: ExtensionEventMessage) => void,
  ) {
    this.emitEvent = emitEvent;
  }

  isRunning(): boolean {
    return this.running;
  }

  respondApproval(requestId: string, decision: ApprovalDecision): boolean {
    const entry = this.pendingApprovals.get(requestId);
    if (!entry) {
      return false;
    }
    this.pendingApprovals.delete(requestId);
    if (decision === 'allow-session') {
      this.policyEngine.allowForSession(entry.toolName, entry.matchedRule);
    }
    entry.resolve(decision);
    return true;
  }

  async abort(): Promise<boolean> {
    if (!this.running) {
      return false;
    }
    this.abortedByUser = true;
    for (const [id, entry] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(id);
      entry.resolve('deny');
    }
    try {
      this.activeAgent?.abort();
    } catch {
      // ignore
    }
    return true;
  }

  private requestInlineApproval(
    messageId: string,
    toolUseId: string,
    toolName: string,
    input: Record<string, unknown>,
    reason: string,
    riskLevel: 'high' | 'medium',
    matchedRule: string | undefined,
    signal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    const requestId = `apr_${crypto.randomUUID().slice(0, 10)}`;
    const approval: PendingApproval = {
      requestId,
      toolUseId,
      toolName,
      input,
      reason,
      riskLevel,
      matchedRule,
    };

    this.emitEvent({
      kind: 'event:approvalRequest',
      payload: { messageId, approval },
    });

    return new Promise<ApprovalDecision>((resolve) => {
      if (signal?.aborted) {
        resolve('deny');
        return;
      }

      const onAbort = () => {
        this.pendingApprovals.delete(requestId);
        resolve('deny');
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      this.pendingApprovals.set(requestId, {
        requestId,
        toolName,
        matchedRule,
        resolve: (decision) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(decision);
        },
      });
    });
  }

  async sendMessage(
    userText: string,
    attachedContext?: AttachedContext,
  ): Promise<{ started: boolean; turnId: string }> {
    if (this.running) {
      throw new Error('An agent turn is already running. Please wait or click Stop first.');
    }

    const upstream = await this.profileManager.resolveActiveProfile();
    if (!upstream || !upstream.apiKey) {
      throw new Error('No API profile configured. Open Settings to add a Base URL, API Key, and Model ID.');
    }
    if (!SUPPORTED_PROTOCOLS.has(upstream.profile.protocol)) {
      throw new Error(
        `Protocol "${upstream.profile.protocol}" is scheduled for Phase 3 (OAuth). Supported protocols: anthropic, openai-chat, openai-responses, google-gemini.`,
      );
    }

    const turnId = `turn_${crypto.randomUUID().slice(0, 10)}`;
    const { prompt, labels } = this.ideContextService.buildPromptWithContext(userText, attachedContext);

    const userMsg: ChatMessage = {
      id: `msg_u_${crypto.randomUUID().slice(0, 8)}`,
      role: 'user',
      content: userText,
      createdAt: Date.now(),
      attachedContextLabel: labels.length > 0 ? labels : undefined,
    };
    await this.sessionManager.appendMessage(userMsg);
    this.emitEvent({ kind: 'event:userMessage', payload: userMsg });

    const assistantMsgId = `msg_a_${crypto.randomUUID().slice(0, 8)}`;
    const assistantMsg: ChatMessage = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      thinking: '',
      segments: [],
      modelId: upstream.profile.modelId,
      profileName: upstream.profile.name,
      toolCalls: [],
      fileChanges: [],
      createdAt: Date.now(),
      isStreaming: true,
    };
    await this.sessionManager.appendMessage(assistantMsg);
    this.emitEvent({
      kind: 'event:assistantStart',
      payload: {
        messageId: assistantMsgId,
        turnId,
        modelId: upstream.profile.modelId,
        profileName: upstream.profile.name,
      },
    });

    this.running = true;
    this.abortedByUser = false;
    this.emitEvent({ kind: 'event:runningState', payload: { isRunning: true } });

    void this.executeTurn(prompt, turnId, assistantMsgId, upstream.profile, upstream.apiKey);
    return { started: true, turnId };
  }

  private async executeTurn(
    prompt: string,
    turnId: string,
    assistantMsgId: string,
    profile: ModelProfile,
    apiKey: string,
  ): Promise<void> {
    const startedAt = Date.now();
    const workspaceRoots = this.ideContextService.getWorkspaceRoots();
    const cwd = workspaceRoots[0] ?? process.cwd();
    const maxTurns = vscode.workspace.getConfiguration('velocode').get<number>('maxTurns', 50);

    const toolMap = new Map<string, ToolCallState>();
    const changeMap = new Map<string, FileChangeRecord>();
    const deniedToolIds = new Set<string>();
    const segments: MessageSegment[] = [];
    const toolSegmentIds = new Set<string>();

    let accumulatedText = '';
    let accumulatedThinking = '';
    let streamedTextLen = 0;
    let streamedThinkingLen = 0;
    let needsTextBreak = false;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let turnCount = 0;
    let turnError: string | undefined;

    const appendTextDelta = (delta: string) => {
      if (!delta) return;
      let prefix = '';
      if (needsTextBreak) {
        needsTextBreak = false;
        if (accumulatedText.length > 0 && !accumulatedText.endsWith('\n')) {
          accumulatedText += '\n\n';
        }
        const lastSeg = segments[segments.length - 1];
        if (lastSeg && lastSeg.type === 'text' && !lastSeg.text.endsWith('\n')) {
          prefix = '\n\n';
        }
      }
      const chunk = prefix + delta;
      accumulatedText += delta;
      const lastSeg = segments[segments.length - 1];
      if (lastSeg && lastSeg.type === 'text') {
        lastSeg.text += chunk;
      } else {
        segments.push({ type: 'text', text: chunk });
      }
      this.emitEvent({
        kind: 'event:textDelta',
        payload: { messageId: assistantMsgId, delta: chunk },
      });
    };

    const appendThinkingDelta = (delta: string) => {
      if (!delta) return;
      const now = Date.now();
      accumulatedThinking += delta;
      const lastSeg = segments[segments.length - 1];
      if (lastSeg && lastSeg.type === 'thinking') {
        lastSeg.text += delta;
        lastSeg.endedAt = now;
      } else {
        segments.push({ type: 'thinking', text: delta, startedAt: now, endedAt: now });
      }
      this.emitEvent({
        kind: 'event:thinkingDelta',
        payload: { messageId: assistantMsgId, delta },
      });
    };

    const upsertTool = (tool: ToolCallState) => {
      toolMap.set(tool.toolUseId, tool);
      if (!toolSegmentIds.has(tool.toolUseId)) {
        toolSegmentIds.add(tool.toolUseId);
        segments.push({ type: 'tool', toolUseId: tool.toolUseId });
      }
      this.emitEvent({
        kind: 'event:toolUpdate',
        payload: { messageId: assistantMsgId, toolCall: { ...tool } },
      });
    };

    try {
      const { core, ai } = await loadPiModules();
      const model = buildPiModel(profile);
      const tools = createCodingTools(cwd, ai.Type);

      const activeSession = this.sessionManager.getActiveSession();
      const restoredMessages = Array.isArray(activeSession?.agentMessages)
        ? (activeSession.agentMessages as AgentMessage[])
        : [];

      const agent = new core.Agent({
        sessionId: activeSession?.id,
        toolExecution: 'sequential',
        initialState: {
          systemPrompt: buildSystemPrompt(cwd),
          model,
          thinkingLevel: 'off',
          tools,
          messages: restoredMessages,
        },
        getApiKey: () => apiKey,
        streamFn: (m, ctx, opts) =>
          runWithDirectFetch(
            {
              logger: this.logger,
              allowAnthropicBearerFallback: profile.protocol === 'anthropic',
              connectTimeoutMs: profile.timeoutMs ?? 45_000,
            },
            () => ai.streamSimple(m, ctx, opts),
          ),
        transformContext: async (messages) => compactAgentMessages(messages),
        beforeToolCall: async ({ toolCall, args }, signal) => {
          const toolUseId = toolCall.id || `tool_${crypto.randomUUID().slice(0, 8)}`;
          const toolName = toolCall.name;
          const toolInputObj = asRecord(args);

          const evaluation = this.policyEngine.evaluate(toolName, toolInputObj, workspaceRoots);
          this.logger.debug(`[beforeToolCall] ${toolName} -> ${evaluation.decision} (${evaluation.reason})`);

          if (evaluation.decision === 'deny') {
            deniedToolIds.add(toolUseId);
            upsertTool({
              toolUseId,
              toolName,
              input: toolInputObj,
              status: 'denied',
              resultPreview: evaluation.reason,
              isError: true,
              startedAt: Date.now(),
              endedAt: Date.now(),
            });
            return { block: true, reason: evaluation.reason };
          }

          if (evaluation.decision === 'ask') {
            upsertTool({
              toolUseId,
              toolName,
              input: toolInputObj,
              status: 'awaiting-approval',
              startedAt: Date.now(),
            });

            const decision = await this.requestInlineApproval(
              assistantMsgId,
              toolUseId,
              toolName,
              toolInputObj,
              evaluation.reason,
              evaluation.riskLevel === 'high' ? 'high' : 'medium',
              evaluation.matchedRule,
              signal,
            );

            if (decision === 'deny') {
              deniedToolIds.add(toolUseId);
              upsertTool({
                toolUseId,
                toolName,
                input: toolInputObj,
                status: 'denied',
                resultPreview: 'Denied by user',
                isError: true,
                startedAt: toolMap.get(toolUseId)?.startedAt ?? Date.now(),
                endedAt: Date.now(),
              });
              return { block: true, reason: 'User denied this high-risk action in VeloCode.' };
            }
          }

          if (FILE_MUTATING_TOOLS.has(toolName)) {
            const targetPath = extractTargetFilePath(toolName, toolInputObj, cwd);
            if (targetPath) {
              const relPath = this.ideContextService.toRelativePath(targetPath);
              await this.snapshotManager.captureBeforeEdit(turnId, targetPath, relPath);
            }
          }

          upsertTool({
            toolUseId,
            toolName,
            input: toolInputObj,
            status: 'running',
            startedAt: toolMap.get(toolUseId)?.startedAt ?? Date.now(),
          });

          return undefined;
        },
        afterToolCall: async ({ toolCall, args, isError }) => {
          const toolName = toolCall.name;
          const toolInputObj = asRecord(args);

          if (!isError && FILE_MUTATING_TOOLS.has(toolName)) {
            const targetPath = extractTargetFilePath(toolName, toolInputObj, cwd);
            if (targetPath) {
              const relPath = this.ideContextService.toRelativePath(targetPath);
              const change = await this.snapshotManager.recordAfterEdit(
                turnId,
                targetPath,
                relPath,
              );
              if (change) {
                changeMap.set(change.id, change);
                this.emitEvent({
                  kind: 'event:fileChange',
                  payload: { messageId: assistantMsgId, change },
                });
              }
            }
          }

          if (turnCount >= maxTurns) {
            return { terminate: true };
          }
          return undefined;
        },
      });

      this.activeAgent = agent;

      const unsubscribe = agent.subscribe((event: AgentEvent) => {
        switch (event.type) {
          case 'turn_start':
            turnCount += 1;
            break;

          case 'message_start': {
            const msg = event.message;
            if (msg && typeof msg === 'object' && 'role' in msg && msg.role === 'assistant') {
              streamedTextLen = 0;
              streamedThinkingLen = 0;
              if (accumulatedText.length > 0) {
                needsTextBreak = true;
              }
            }
            break;
          }

          case 'message_update': {
            const ae = event.assistantMessageEvent;
            if (ae.type === 'text_delta' && ae.delta) {
              streamedTextLen += ae.delta.length;
              appendTextDelta(ae.delta);
            } else if (ae.type === 'thinking_delta' && ae.delta) {
              streamedThinkingLen += ae.delta.length;
              appendThinkingDelta(ae.delta);
            } else if (ae.type === 'error' && ae.error?.errorMessage) {
              turnError = ae.error.errorMessage;
            }
            break;
          }

          case 'message_end': {
            const msg = event.message as AssistantMessage | AgentMessage;
            if (msg && typeof msg === 'object' && 'role' in msg && msg.role === 'assistant') {
              const assistant = msg as AssistantMessage;
              if (assistant.usage) {
                totalInputTokens += assistant.usage.input || 0;
                totalOutputTokens += assistant.usage.output || 0;
                totalCostUsd += assistant.usage.cost?.total || 0;
              }
              if (assistant.stopReason === 'error' && assistant.errorMessage) {
                turnError = assistant.errorMessage;
              } else if (assistant.stopReason === 'aborted') {
                turnError = 'Generation stopped by user.';
              }

              // Fallback if a provider returned non-streamed text blocks
              if (streamedTextLen === 0 && Array.isArray(assistant.content)) {
                const fallbackText = assistant.content
                  .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && Boolean(b.text))
                  .map((b) => b.text)
                  .join('\n');
                if (fallbackText) {
                  streamedTextLen += fallbackText.length;
                  appendTextDelta(fallbackText);
                }
              }
              if (streamedThinkingLen === 0 && Array.isArray(assistant.content)) {
                const fallbackThinking = assistant.content
                  .filter((b): b is { type: 'thinking'; thinking: string } => b.type === 'thinking' && Boolean(b.thinking))
                  .map((b) => b.thinking)
                  .join('\n');
                if (fallbackThinking) {
                  streamedThinkingLen += fallbackThinking.length;
                  appendThinkingDelta(fallbackThinking);
                }
              }
            }
            break;
          }

          case 'tool_execution_start': {
            if (deniedToolIds.has(event.toolCallId)) {
              break;
            }
            const existing = toolMap.get(event.toolCallId);
            upsertTool({
              toolUseId: event.toolCallId,
              toolName: event.toolName,
              input: existing?.input ?? asRecord(event.args),
              status: 'running',
              startedAt: existing?.startedAt ?? Date.now(),
            });
            break;
          }

          case 'tool_execution_update': {
            if (deniedToolIds.has(event.toolCallId)) {
              break;
            }
            const existing = toolMap.get(event.toolCallId);
            upsertTool({
              toolUseId: event.toolCallId,
              toolName: event.toolName,
              input: existing?.input ?? asRecord(event.args),
              status: 'running',
              resultPreview: summarizeToolResult(event.partialResult),
              startedAt: existing?.startedAt ?? Date.now(),
            });
            break;
          }

          case 'tool_execution_end': {
            if (deniedToolIds.has(event.toolCallId)) {
              break;
            }
            const existing = toolMap.get(event.toolCallId);
            upsertTool({
              toolUseId: event.toolCallId,
              toolName: event.toolName,
              input: existing?.input ?? {},
              status: event.isError ? 'error' : 'completed',
              resultPreview: summarizeToolResult(event.result),
              isError: event.isError,
              startedAt: existing?.startedAt ?? Date.now(),
              endedAt: Date.now(),
            });
            break;
          }
        }
      });

      this.logger.info(
        `[agent] Starting Pi Agent turn (${profile.protocol} / ${profile.modelId}, history=${restoredMessages.length} msgs)`,
      );

      try {
        await agent.prompt(prompt);
      } finally {
        unsubscribe();
      }

      if (!turnError && agent.state.errorMessage) {
        turnError = agent.state.errorMessage;
      }
      if (this.abortedByUser && !turnError) {
        turnError = 'Generation stopped by user.';
      }

      // Persist Pi Agent's normalized transcript for seamless Resume, Fork & cross-provider switching
      if (agent.state.messages.length > 0) {
        await this.sessionManager.saveAgentMessages(agent.state.messages);
      }

      const finalUsage: TokenUsageSummary = {
        inputTokens: totalInputTokens || undefined,
        outputTokens: totalOutputTokens || undefined,
        totalCostUsd: totalCostUsd > 0 ? totalCostUsd : undefined,
        durationMs: Date.now() - startedAt,
      };

      await this.sessionManager.updateMessage(assistantMsgId, (msg) => {
        msg.content = accumulatedText || (turnError ? `_${turnError}_` : '');
        msg.thinking = accumulatedThinking || undefined;
        msg.segments =
          segments.length > 0
            ? segments
            : turnError
              ? [{ type: 'text', text: `_${turnError}_` }]
              : undefined;
        msg.toolCalls = Array.from(toolMap.values());
        msg.fileChanges = Array.from(changeMap.values());
        msg.usage = finalUsage;
        msg.isStreaming = false;
      });

      this.emitEvent({
        kind: 'event:assistantDone',
        payload: { messageId: assistantMsgId, usage: finalUsage, error: turnError },
      });
    } catch (error) {
      const errMsg = this.abortedByUser
        ? 'Generation stopped by user.'
        : error instanceof Error
          ? error.message
          : String(error);
      turnError = errMsg;
      if (!this.abortedByUser) {
        this.logger.error('Pi Agent turn execution failed', error);
      }
      const fallbackUsage: TokenUsageSummary = {
        inputTokens: totalInputTokens || undefined,
        outputTokens: totalOutputTokens || undefined,
        durationMs: Date.now() - startedAt,
      };
      await this.sessionManager.updateMessage(assistantMsgId, (msg) => {
        msg.content = accumulatedText || `_${errMsg}_`;
        msg.thinking = accumulatedThinking || undefined;
        msg.segments =
          segments.length > 0 ? segments : [{ type: 'text', text: `_${errMsg}_` }];
        msg.toolCalls = Array.from(toolMap.values());
        msg.fileChanges = Array.from(changeMap.values());
        msg.usage = fallbackUsage;
        msg.isStreaming = false;
      });
      this.emitEvent({
        kind: 'event:assistantDone',
        payload: { messageId: assistantMsgId, usage: fallbackUsage, error: errMsg },
      });
    } finally {
      this.activeAgent = null;
      this.running = false;
      this.emitEvent({ kind: 'event:runningState', payload: { isRunning: false } });
      const sessions = await this.sessionManager.listSessions();
      const active = this.sessionManager.getActiveSession();
      if (active) {
        this.emitEvent({
          kind: 'event:sessionsUpdated',
          payload: { sessions, activeSessionId: active.id },
        });
      }
    }
  }

  async rewindTurn(
    turnId: string,
    _checkpointUuid?: string,
  ): Promise<{ rewound: boolean; message: string }> {
    const localRes = await this.snapshotManager.revertTurn(turnId);
    if (localRes.revertedCount > 0 && localRes.errors.length === 0) {
      return {
        rewound: true,
        message: `Reverted ${localRes.revertedCount} file(s) from VeloCode snapshot.`,
      };
    }
    if (localRes.errors.length > 0) {
      return {
        rewound: localRes.revertedCount > 0,
        message: `Reverted ${localRes.revertedCount} file(s) with errors: ${localRes.errors.join('; ')}`,
      };
    }
    return {
      rewound: false,
      message: 'No revertible file snapshots found for this turn.',
    };
  }
}
