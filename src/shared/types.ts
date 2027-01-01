import type { DiffOp, HunkReviewState } from './diff.js';

export type Locale = 'en' | 'zh-CN';

export type ProtocolType =
  | 'anthropic'
  | 'openai-chat'
  | 'openai-responses'
  | 'google-gemini'
  | 'oauth-gemini'
  | 'oauth-chatgpt';

export type ContextWindowMode = 'standard' | 'maximum';

export interface ModelOption {
  id: string;
  label?: string;
  ownedBy?: string;
  /** Standard window for this model on this profile, in tokens. */
  contextWindow?: number;
  /** Local token budget override; never read from a provider response. */
  contextWindowOverride?: number;
  /** Advertised extended capacity only; not a request to enable it. */
  maxContextWindow?: number;
  /** Local preference only. Never read from provider responses. */
  contextWindowMode?: ContextWindowMode;
  autoCompactTokenLimit?: number;
  supportsExperimentalContext?: boolean;
}

export interface ModelProfile {
  id: string;
  name: string;
  protocol: ProtocolType;
  baseUrl: string;
  modelId: string;
  smallFastModelId?: string;
  customHeaders?: Record<string, string>;
  timeoutMs?: number;
  availableModels?: ModelOption[];
  modelsFetchedAt?: number;
  /** Distinguish legacy ID-only catalogs from a response with no window metadata. */
  modelCatalogVersion?: number;
}

export interface ModelProfilePublic extends ModelProfile {
  hasApiKey: boolean;
  signedIn?: boolean;
  planEnabled?: boolean;
  accountLabel?: string;
  maskedApiKey?: string;
}

export interface SaveProfileInput {
  id?: string;
  name: string;
  protocol: ProtocolType;
  baseUrl: string;
  modelId: string;
  smallFastModelId?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  signIn?: boolean;
  googleLogin?: 'gcloud' | 'json';
  customHeaders?: Record<string, string>;
  timeoutMs?: number;
}

export type CanonicalApprovalMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk' | 'bypassPermissions';

/** Persisted aliases remain readable. */
export type ApprovalMode = CanonicalApprovalMode | 'manual' | 'accept-edits' | 'silent-safe';

export interface ToolHookConfig {
  id: string;
  event: 'beforeToolCall' | 'afterToolCall';
  /** Regex or pipe-separated tool names (e.g. "Edit|Write|MultiEdit" or "*" or "Bash") */
  toolMatcher: string;
  /** Shell command run in the workspace root */
  command: string;
  enabled: boolean;
  timeoutMs?: number;
}

export interface CommandSandboxConfig {
  /** Experimental OS-level command sandbox (macOS sandbox-exec / Linux bwrap) */
  enabled: boolean;
  /** Allow outbound network access inside sandboxed commands */
  allowNetwork: boolean;
}

export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high';

export type ThinkingDisplayMode = 'auto-collapse' | 'always-expand' | 'intent-only';

export interface ThinkingPreferences {
  reasoningEffort: ReasoningEffort;
  displayMode: ThinkingDisplayMode;
}

export type TodoItemStatus = 'pending' | 'in_progress' | 'completed';

export interface TodoItem {
  id: string;
  content: string;
  status: TodoItemStatus;
  activeForm?: string;
}

export interface TaskPlanState {
  title?: string;
  items: TodoItem[];
  updatedAt: number;
}

export type BudgetMode = 'unlimited' | 'custom';

export interface ExecutionBudgetConfig {
  mode: BudgetMode;
  /** Max tool steps / turns per prompt when mode === 'custom' (0 = unlimited) */
  maxTurns: number;
  /** Max cumulative tokens (input + output) per prompt when mode === 'custom' (0 = unlimited) */
  maxTokenBudget: number;
  /** Consecutive identical calls or repeated errors before circuit breaker pauses (3-10, default 4) */
  loopBreakerThreshold: number;
}

export interface TurnPauseNotice {
  kind: 'loop-breaker' | 'budget-turns' | 'budget-tokens';
  reason: string;
  detail?: string;
  toolName?: string;
  repeatCount?: number;
  turnsUsed?: number;
  tokensUsed?: number;
}

export interface CompactionNotice {
  level: 'L1' | 'L2' | 'manual';
  beforeTokens: number;
  afterTokens: number;
  compactedMessagesCount: number;
  summaryPreview?: string;
  timestamp: number;
}

export interface SecurityPolicyConfig {
  approvalMode: ApprovalMode;
  customDenyPatterns: string[];
  customAskPatterns: string[];
  sensitiveFilePatterns: string[];
  /** REQ-16: persistent allowed shell command prefixes (e.g. "pnpm test", "git status") */
  allowedCommandPrefixes?: string[];
  /** REQ-16: lightweight beforeToolCall / afterToolCall shell hooks */
  hooks?: ToolHookConfig[];
  /** REQ-16: optional experimental OS-level command sandbox */
  sandbox?: CommandSandboxConfig;
  /** REQ-17: enable built-in WebSearch & WebFetch tools (default true) */
  enableWebTools?: boolean;
}

export type ApprovalDecision = 'allow' | 'allow-session' | 'allow-always' | 'deny';

export interface PendingApproval {
  requestId: string;
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  reason: string;
  riskLevel: 'high' | 'medium';
  matchedRule?: string;
  /** REQ-16: suggested command prefix for one-click persistent allowlist ("Always allow `pnpm test`") */
  suggestedPrefix?: string;
}

export interface ToolCallState {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  status: 'running' | 'awaiting-approval' | 'completed' | 'denied' | 'error';
  resultPreview?: string;
  dataset?: import('./visualization.js').TabularDataset;
  isError?: boolean;
  startedAt: number;
  endedAt?: number;
  approval?: PendingApproval;
  /** REQ-09: exact range & content sent to the model by the Read tool */
  readMeta?: ReadMeta;
  /** REQ-10: image read by the Read tool (data fetched lazily for previews) */
  imageMeta?: ImageMeta;
}

export type ImageVisionStatus = 'sent' | 'unsupported' | 'too-large' | 'svg-text';

export interface ImageMeta {
  digest?: string;
  filePath: string;
  mimeType: string;
  width?: number;
  height?: number;
  bytes: number;
  visionStatus: ImageVisionStatus;
}

/** REQ-10: image attached by the user in the composer (base64 without data: prefix). */
export interface ImageAttachment {
  id: string;
  name?: string;
  mimeType: string;
  data: string;
  width?: number;
  height?: number;
  bytes?: number;
}

export interface ReadMeta {
  filePath: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  /** Exactly what the model received (line-numbered `N | text`, incl. truncation markers) */
  content?: string;
}

export interface FileChangeRecord {
  id: string;
  /** Last successful tool call contributing to this turn's file snapshot. */
  toolUseId?: string;
  turnId: string;
  checkpointUuid?: string;
  filePath: string;
  relativePath: string;
  status: 'created' | 'modified' | 'deleted';
  addedLines: number;
  removedLines: number;
  reverted?: boolean;
  /** REQ-06 in-chat review state (Pending / Applied / Partial / Reverted / Outdated) */
  reviewStatus?: FileReviewStatus;
  /** Monotonic version bumped on every content/review change (drives webview Diff refetch) */
  version?: number;
}

export type FileReviewStatus = 'pending' | 'applied' | 'partial' | 'reverted' | 'outdated';

export interface DiffHunkView {
  id: number;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  added: number;
  removed: number;
  state: HunkReviewState;
  lines: DiffOp[];
}

export interface FileDiffDetail {
  changeId: string;
  turnId: string;
  filePath: string;
  relativePath: string;
  status: FileChangeRecord['status'];
  reviewStatus: FileReviewStatus;
  version: number;
  hunks: DiffHunkView[];
  /** Full old/new line arrays for on-demand context expansion (omitted for very large files) */
  oldContentLines?: string[];
  newContentLines?: string[];
}

export type DiffReviewAction = 'accept' | 'reject';

export interface IdeDiagnosticItem {
  filePath: string;
  relativePath: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  message: string;
  source?: string;
  code?: string;
}

export interface IdeContextState {
  workspaceName?: string;
  workspaceRoot?: string;
  activeFile?: {
    filePath: string;
    relativePath: string;
    languageId: string;
  };
  selection?: {
    filePath: string;
    relativePath: string;
    startLine: number;
    endLine: number;
    text: string;
    /** REQ-08: enclosing symbol (function / class / component) from the language server */
    symbolName?: string;
    symbolKind?: string;
    languageId?: string;
  };
  diagnostics: IdeDiagnosticItem[];
}

export interface AttachedContext {
  includeActiveFile?: boolean;
  includeSelection?: boolean;
  includeDiagnostics?: boolean;
  extraFiles?: string[];
}

/** REQ-08: structured snapshot of a code selection attached to a user message. */
export interface CodeSnippetRef {
  id: string;
  filePath: string;
  relativePath: string;
  startLine: number;
  endLine: number;
  languageId?: string;
  symbolName?: string;
  symbolKind?: string;
  /** Exact code at send time (survives later line drift) */
  code: string;
  capturedAt: number;
}

/** Result of validating a chat-mentioned path against the workspace (REQ-07). */
export interface PathCheckResult {
  exists: boolean;
  isDirectory: boolean;
  resolvedPath?: string;
  relativePath?: string;
}

export interface TokenUsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  durationMs?: number;
  contextTokens?: number;
  contextWindow?: number;
  toolCallCount?: number;
}

export type MessageSegment =
  | {
      type: 'thinking';
      text: string;
      startedAt?: number;
      endedAt?: number;
      isComplete?: boolean;
    }
  | {
      type: 'text';
      text: string;
    }
  | {
      type: 'tool';
      toolUseId: string;
    }
  | {
      /** Real-time steering message injected mid-run (REQ-03) */
      type: 'steer';
      id: string;
      text: string;
      injectedAt: number;
    };

/** A follow-up message waiting in the extension-side queue (REQ-03). */
export interface QueuedMessage {
  id: string;
  text: string;
  context?: AttachedContext;
  /** REQ-10: images attached to the queued message */
  images?: ImageAttachment[];
  /** Display labels of the IDE context snapshot captured at enqueue time */
  contextLabels?: string[];
  createdAt: number;
}

/** A steering message submitted mid-run that has not yet been consumed by the agent loop. */
export interface PendingSteer {
  id: string;
  text: string;
  createdAt: number;
}

export type QueuePauseReason = 'error' | 'aborted' | 'paused' | 'approval' | 'manual';

export interface MessageQueueState {
  items: QueuedMessage[];
  pendingSteers: PendingSteer[];
  paused: boolean;
  pauseReason?: QueuePauseReason;
  pauseDetail?: string;
}

export interface SessionModel {
  profileId: string;
  modelId: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  thinking?: string;
  segments?: MessageSegment[];
  modelId?: string;
  profileId?: string;
  profileName?: string;
  modelSwitch?: { from: SessionModel; to: SessionModel };
  toolCalls?: ToolCallState[];
  fileChanges?: FileChangeRecord[];
  plan?: TaskPlanState;
  checkpointUuid?: string;
  createdAt: number;
  attachedContextLabel?: string[];
  /** REQ-08: semantic code selections attached to this (user) message */
  attachedSnippets?: CodeSnippetRef[];
  /** REQ-10: images attached by the user */
  attachedImages?: ImageAttachment[];
  /** REQ-10: e.g. images were not sent because the model lacks vision */
  imageNotice?: string;
  usage?: TokenUsageSummary;
  pauseNotice?: TurnPauseNotice;
  compactions?: CompactionNotice[];
  /** REQ-13: memory entries saved during this turn (inline Edit / Undo notice) */
  memoryNotices?: MemoryNotice[];
  isStreaming?: boolean;
}

export interface SessionSummary {
  id: string;
  sdkSessionId?: string;
  title: string;
  workspaceKey: string;
  workspaceName?: string;
  workspaceRoot?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  parentSessionId?: string;
  /** REQ-14: user-pinned session (floats to top group) */
  pinned?: boolean;
  /** REQ-14: archived session (hidden from default list unless toggled) */
  archived?: boolean;
  /** REQ-14: detected Git branch when last updated */
  gitBranch?: string;
  /** REQ-14: cumulative distinct non-reverted files modified in this session */
  changedFilesCount?: number;
}

export interface SessionSearchSnippet {
  messageId?: string;
  role?: 'user' | 'assistant' | 'tool' | 'title';
  text: string;
  /** Inclusive-start, exclusive-end highlight ranges inside `text` */
  highlights: Array<[number, number]>;
}

export interface SessionSearchResult {
  session: SessionSummary;
  score: number;
  snippets: SessionSearchSnippet[];
}

export interface ContextUsage {
  window: number;
  total: number;
  parts: { system: number; summary: number; user: number; assistant: number; tools: number };
}

export interface SessionDetail extends SessionSummary {
  selectedModel?: SessionModel;
  messages: ChatMessage[];
  /** Serialized Pi Agent message history for cross-provider resume and fork */
  agentMessages?: unknown[];
  /** Latest task checklist state for this session */
  activePlan?: TaskPlanState;
  /** REQ-13: memory item ids temporarily unchecked for this session only */
  memoryExcluded?: string[];
}

export interface BootstrapState {
  locale: Locale;
  profiles: ModelProfilePublic[];
  activeProfileId: string | null;
  securityPolicy: SecurityPolicyConfig;
  executionBudget: ExecutionBudgetConfig;
  thinkingPreferences: ThinkingPreferences;
  ideContext: IdeContextState;
  sessions: SessionSummary[];
  activeSession: SessionDetail;
  isRunning: boolean;
  messageQueue?: MessageQueueState;
  memory?: MemoryState;
  mcp?: McpState;
  background?: BackgroundProcessInfo[];
  subAgents?: SubAgentInfo[];
}

// ---------------------------------------------------------------------------
// REQ-05: Multi-Agent parallel collaboration & Git Worktree isolation
// ---------------------------------------------------------------------------

export type SubAgentMode = 'read-only' | 'worktree';
export type SubAgentStatus = 'running' | 'completed' | 'aborted' | 'failed';
export type SubAgentWorktreeStatus = 'active' | 'merged' | 'discarded' | 'none';

export interface SubAgentLogEntry {
  timestamp: number;
  kind: 'tool' | 'text' | 'error' | 'info';
  label: string;
  detail?: string;
}

export interface SubAgentInfo {
  id: string;
  title: string;
  goal: string;
  mode: SubAgentMode;
  status: SubAgentStatus;
  paused?: boolean;
  startedAt: number;
  endedAt?: number;
  toolCallCount: number;
  summary?: string;
  error?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeStatus: SubAgentWorktreeStatus;
  changedFiles: string[];
  logs: SubAgentLogEntry[];
}

// ---------------------------------------------------------------------------
// REQ-04: Background commands
// ---------------------------------------------------------------------------

export interface BackgroundProcessInfo {
  id: string;
  sessionId?: string;
  command: string;
  cwd: string;
  pid?: number;
  status: 'running' | 'exited' | 'killed' | 'failed';
  exitCode?: number | null;
  signal?: string;
  startedAt: number;
  endedAt?: number;
  /** Listening ports auto-detected from output */
  ports: number[];
  /** Most recent output lines (tail) */
  lastLines: string[];
  origin: 'agent' | 'user';
  toolUseId?: string;
}

// ---------------------------------------------------------------------------
// REQ-15: MCP servers
// ---------------------------------------------------------------------------

export type McpScope = 'global' | 'workspace';
export type McpTransportType = 'stdio' | 'sse' | 'http';
export type McpConnectionStatus = 'disabled' | 'connecting' | 'connected' | 'disconnected' | 'error';

/** Editable server configuration (standard `mcpServers` entry + VeloCode extensions). */
export interface McpServerConfigInput {
  name: string;
  type?: McpTransportType;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  disabledTools?: string[];
  /** Tool names auto-approved without inline confirmation (`*` = all tools of this server) */
  autoApprove?: string[];
}

export interface McpToolInfo {
  name: string;
  /** Name exposed to the model (`mcp__server__tool`) */
  agentToolName: string;
  description?: string;
  enabled: boolean;
  autoApprove: boolean;
  readOnly: boolean;
}

export interface McpServerState {
  name: string;
  scope: McpScope;
  configPath: string;
  transport: McpTransportType;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  /** Sensitive values are masked for display (`••••abcd`) */
  env?: Record<string, string>;
  headers?: Record<string, string>;
  enabled: boolean;
  status: McpConnectionStatus;
  error?: string;
  logs: string[];
  serverVersion?: string;
  autoApproveAll: boolean;
  tools: McpToolInfo[];
  resources: Array<{ uri: string; name?: string; description?: string }>;
  prompts: Array<{ name: string; description?: string }>;
}

export interface McpState {
  servers: McpServerState[];
  globalConfigPath: string;
  workspaceConfigPath?: string;
}

// ---------------------------------------------------------------------------
// REQ-13: Cross-session memory
// ---------------------------------------------------------------------------

export interface MemoryItem {
  id: string;
  scope: 'project';
  /** `entry`: single bullet (editable); `rule-file`: whole file such as CLAUDE.md / AGENTS.md */
  kind: 'entry' | 'rule-file';
  /** Display name for local memory files or workspace-relative path for shared rules */
  source: string;
  title: string;
  content: string;
  enabled: boolean;
  editable: boolean;
  line?: number;
  /** Sub-directory scope for nested rule files */
  appliesTo?: string;
}

export interface MemoryState {
  items: MemoryItem[];
  sessionExcluded: string[];
  projectFile?: string;
}

export interface MemoryPromptSummary {
  projectCount: number;
  loadedIds: string[];
}

export interface MemoryNotice {
  toolUseId?: string;
  itemId: string;
  scope: 'project';
  content: string;
  undone?: boolean;
  createdAt: number;
}
