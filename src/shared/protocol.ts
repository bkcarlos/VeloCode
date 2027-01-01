import type {
  ApprovalDecision,
  AttachedContext,
  BackgroundProcessInfo,
  BootstrapState,
  ChatMessage,
  CompactionNotice,
  ContextUsage,
  ContextWindowMode,
  DiffReviewAction,
  ExecutionBudgetConfig,
  FileChangeRecord,
  FileDiffDetail,
  IdeContextState,
  ImageAttachment,
  Locale,
  McpScope,
  McpServerConfigInput,
  McpState,
  MemoryNotice,
  MemoryState,
  MessageQueueState,
  MessageSegment,
  QueuedMessage,
  ModelOption,
  ModelProfilePublic,
  PendingApproval,
  PathCheckResult,
  SaveProfileInput,
  SecurityPolicyConfig,
  SessionDetail,
  SessionSearchResult,
  SessionSummary,
  SubAgentInfo,
  TaskPlanState,
  ThinkingPreferences,
  TokenUsageSummary,
  ToolCallState,
  TurnPauseNotice,
} from './types.js';

export interface RpcMethodMap {
  'bootstrap': { params: undefined; result: BootstrapState };
  'chat:send': {
    params: { text: string; context?: AttachedContext; images?: ImageAttachment[] };
    /** When a turn is already running the message is queued instead (`queued: true`). */
    result: { started: boolean; turnId: string; queued?: boolean; queueItemId?: string };
  };
  'chat:steer': {
    params: { text: string; context?: AttachedContext };
    /** `steered`: injected into the running turn; `started`: no turn was running so a new turn started. */
    result: { mode: 'steered' | 'started'; steerId?: string; turnId?: string };
  };
  'queue:steer': { params: { id: string }; result: MessageQueueState };
  'queue:update': {
    params: { id: string; text: string };
    result: MessageQueueState;
  };
  'queue:remove': {
    params: { id: string };
    result: { removed?: QueuedMessage; state: MessageQueueState };
  };
  'queue:reorder': {
    params: { orderedIds: string[] };
    result: MessageQueueState;
  };
  'queue:resume': { params: undefined; result: MessageQueueState };
  'queue:pause': { params: undefined; result: MessageQueueState };
  'queue:clear': { params: undefined; result: MessageQueueState };
  'chat:abort': { params: undefined; result: { aborted: boolean } };
  'chat:contextUsage': { params: { modelId: string }; result: ContextUsage };
  'chat:compact': {
    params: { focus?: string } | undefined;
    result: {
      compacted: boolean;
      message: string;
      notice?: CompactionNotice;
      systemMessage?: ChatMessage;
    };
  };
  'approval:respond': {
    params: { requestId: string; decision: ApprovalDecision };
    result: { accepted: boolean };
  };
  'diff:open': {
    params: { changeId: string };
    result: { opened: boolean };
  };
  'diff:get': {
    params: { changeId: string };
    result: { available: boolean; detail?: FileDiffDetail };
  };
  'diff:review': {
    params: { changeId: string; action: DiffReviewAction; hunkIds?: number[] };
    result: { ok: boolean; message: string; record?: FileChangeRecord; detail?: FileDiffDetail };
  };
  'diff:reviewTurn': {
    params: { turnId: string; action: DiffReviewAction };
    result: { records: FileChangeRecord[]; errors: string[]; count: number };
  };
  'diff:revertFile': {
    params: { changeId: string };
    result: { reverted: boolean; message?: string };
  };
  'diff:rewindTurn': {
    params: { turnId: string; checkpointUuid?: string };
    result: { rewound: boolean; message?: string };
  };
  'profile:manageChatGPTUsage': {
    params: undefined;
    result: boolean;
  };
  'profile:save': {
    params: SaveProfileInput;
    result: {
      profiles: ModelProfilePublic[];
      activeProfileId: string | null;
      modelsFetchedCount?: number;
      modelsFetchError?: string;
    };
  };
  'profile:signOut': {
    params: { id: string };
    result: { profiles: ModelProfilePublic[]; activeProfileId: string | null };
  };
  'profile:delete': {
    params: { id: string };
    result: { profiles: ModelProfilePublic[]; activeProfileId: string | null };
  };
  'profile:setActive': {
    params: { id: string };
    result: { activeProfileId: string | null };
  };
  'profile:setContextWindowOverride': {
    params: { profileId: string; modelId: string; contextWindow: number | null };
    result: { profiles: ModelProfilePublic[]; activeProfileId: string | null };
  };
  'profile:setContextWindowMode': {
    params: { profileId: string; modelId: string; mode: ContextWindowMode };
    result: { profiles: ModelProfilePublic[]; activeProfileId: string | null };
  };
  'profile:selectModel': {
    params: { profileId: string; modelId: string };
    result: { profiles: ModelProfilePublic[]; activeProfileId: string | null; modelId: string };
  };
  'profile:fetchModels': {
    params: { id: string };
    result: {
      ok: boolean;
      models: ModelOption[];
      message: string;
      profiles: ModelProfilePublic[];
      activeProfileId: string | null;
    };
  };
  'profile:test': {
    params: { id: string };
    result: { ok: boolean; latencyMs: number; message: string };
  };
  'policy:update': {
    params: Partial<SecurityPolicyConfig>;
    result: SecurityPolicyConfig;
  };
  'budget:update': {
    params: Partial<ExecutionBudgetConfig>;
    result: ExecutionBudgetConfig;
  };
  'thinking:update': {
    params: Partial<ThinkingPreferences>;
    result: ThinkingPreferences;
  };
  'locale:update': {
    params: { locale: Locale };
    result: { locale: Locale };
  };
  'session:new': {
    params: undefined;
    result: { sessions: SessionSummary[]; activeSession: SessionDetail };
  };
  'session:list': {
    params: { scope?: 'workspace' | 'all'; includeArchived?: boolean } | undefined;
    result: { sessions: SessionSummary[] };
  };
  'session:search': {
    params: { query: string; scope?: 'workspace' | 'all'; includeArchived?: boolean; limit?: number };
    result: { results: SessionSearchResult[] };
  };
  'session:fork': {
    params: { id?: string; upToMessageId?: string; workspaceKey?: string };
    result: { sessions: SessionSummary[]; activeSession: SessionDetail };
  };
  'session:select': {
    params: { id: string; workspaceKey?: string };
    result: { activeSession: SessionDetail };
  };
  'session:rename': {
    params: { id: string; title: string; workspaceKey?: string };
    result: { sessions: SessionSummary[]; activeSession?: SessionDetail };
  };
  'session:pin': {
    params: { id: string; pinned: boolean; workspaceKey?: string };
    result: { sessions: SessionSummary[] };
  };
  'session:archive': {
    params: { id: string; archived: boolean; workspaceKey?: string };
    result: { sessions: SessionSummary[] };
  };
  'session:delete': {
    params: { id: string; workspaceKey?: string };
    result: { sessions: SessionSummary[]; activeSession: SessionDetail };
  };
  'session:deleteBatch': {
    params: { items: Array<{ id: string; workspaceKey?: string }> };
    result: { sessions: SessionSummary[]; activeSession: SessionDetail };
  };
  'session:export': {
    params: { id: string; format: 'markdown' | 'json'; workspaceKey?: string };
    result: { exported: boolean; filePath?: string; message?: string };
  };
  'ide:searchFiles': {
    params: { query: string };
    result: { files: string[] };
  };
  'ide:checkPaths': {
    params: { paths: string[] };
    result: { results: Record<string, PathCheckResult> };
  };
  'ide:openFile': {
    params: { path: string; line?: number; column?: number; endLine?: number; split?: boolean };
    result: { opened: boolean; message?: string };
  };
  'ide:readRange': {
    params: { path: string; startLine: number; endLine: number };
    result: { exists: boolean; text?: string };
  };
  'ide:readImage': {
    params: { path: string; toolUseId?: string; digest?: string; markdown?: boolean };
    result: { dataUrl?: string; width?: number; height?: number; bytes?: number; error?: string };
  };
  'memory:list': { params: undefined; result: MemoryState };
  'memory:add': { params: { content: string }; result: MemoryState };
  'memory:update': {
    params: { id: string; content?: string; enabled?: boolean };
    result: MemoryState;
  };
  'memory:delete': { params: { id: string }; result: MemoryState };
  'memory:setSessionExcluded': { params: { id: string; excluded: boolean }; result: MemoryState };
  'memory:openSource': { params: { id?: string }; result: { opened: boolean } };
  /** Undo an inline "memory saved" notice (deletes the entry and marks the notice undone) */
  'memory:undoNotice': { params: { messageId: string; itemId: string }; result: MemoryState };
  /** Edit the content behind an inline "memory saved" notice */
  'memory:editNotice': {
    params: { messageId: string; itemId: string; content: string };
    result: { state: MemoryState; itemId?: string };
  };
  'mcp:list': { params: undefined; result: McpState };
  'mcp:saveServer': {
    params: { scope: McpScope; originalName?: string; server: McpServerConfigInput };
    result: McpState;
  };
  'mcp:deleteServer': { params: { name: string; scope: McpScope }; result: McpState };
  'mcp:toggleServer': { params: { name: string; scope: McpScope; enabled: boolean }; result: McpState };
  'mcp:reconnect': { params: { name: string; scope: McpScope }; result: McpState };
  'mcp:toggleTool': {
    params: { name: string; scope: McpScope; tool: string; enabled: boolean };
    result: McpState;
  };
  'mcp:setAutoApprove': {
    params: { name: string; scope: McpScope; tool?: string; autoApprove: boolean };
    result: McpState;
  };
  'mcp:getServerConfig': {
    params: { name: string; scope: McpScope };
    result: { server?: McpServerConfigInput };
  };
  'mcp:openConfig': { params: { scope: McpScope }; result: { opened: boolean } };
  'bg:list': { params: undefined; result: { processes: BackgroundProcessInfo[] } };
  'bg:logs': { params: { id: string; lines?: number }; result: { text: string; info?: BackgroundProcessInfo } };
  'bg:kill': { params: { id: string }; result: { killed: boolean } };
  'bg:restart': { params: { id: string }; result: { info?: BackgroundProcessInfo } };
  'bg:remove': { params: { id: string }; result: { removed: boolean } };
  'bg:openPort': { params: { port: number }; result: { opened: boolean } };
  /** Move a running foreground Bash tool call into the background */
  'bash:moveToBackground': { params: { toolUseId: string }; result: { moved: boolean; id?: string } };
  /** REQ-05: Multi-Agent collaboration & worktree management */
  'subagent:list': { params: undefined; result: { subAgents: SubAgentInfo[] } };
  'subagent:setPaused': { params: { id: string; paused: boolean }; result: { updated: boolean } };
  'subagent:cancel': { params: { id: string }; result: { cancelled: boolean } };
  'subagent:merge': {
    params: { id: string };
    result: { merged: boolean; files: string[]; message: string };
  };
  'subagent:discard': { params: { id: string }; result: { discarded: boolean } };
  'subagent:clear': { params: undefined; result: { subAgents: SubAgentInfo[] } };
}

export type RpcMethod = keyof RpcMethodMap;

export interface RpcRequestMessage<M extends RpcMethod = RpcMethod> {
  kind: 'rpc:request';
  id: string;
  method: M;
  params: RpcMethodMap[M]['params'];
}

export interface RpcResponseMessage {
  kind: 'rpc:response';
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export type ExtensionEventMessage =
  | { kind: 'event:ideContext'; payload: IdeContextState }
  | { kind: 'event:runningState'; payload: { isRunning: boolean } }
  | { kind: 'event:userMessage'; payload: ChatMessage }
  | {
      kind: 'event:assistantStart';
      payload: { messageId: string; turnId: string; modelId?: string; profileName?: string };
    }
  | { kind: 'event:textDelta'; payload: { messageId: string; delta: string } }
  | { kind: 'event:thinkingDelta'; payload: { messageId: string; delta: string } }
  | { kind: 'event:thinkingEnd'; payload: { messageId: string } }
  | { kind: 'event:toolUpdate'; payload: { messageId: string; toolCall: ToolCallState } }
  | { kind: 'event:planUpdate'; payload: { messageId: string; plan: TaskPlanState } }
  | { kind: 'event:queueUpdated'; payload: MessageQueueState }
  | { kind: 'event:memoryUpdated'; payload: MemoryState }
  | { kind: 'event:mcpUpdated'; payload: McpState }
  | { kind: 'event:backgroundUpdated'; payload: { processes: BackgroundProcessInfo[] } }
  | { kind: 'event:subAgentsUpdated'; payload: { subAgents: SubAgentInfo[] } }
  | { kind: 'event:backgroundExited'; payload: { info: BackgroundProcessInfo; tail: string } }
  | { kind: 'event:foregroundCommand'; payload: { toolUseId: string; active: boolean } }
  | { kind: 'event:memorySaved'; payload: { messageId: string; notice: MemoryNotice } }
  | {
      kind: 'event:steerInjected';
      payload: { messageId: string; segment: Extract<MessageSegment, { type: 'steer' }> };
    }
  | { kind: 'event:approvalRequest'; payload: { messageId: string; approval: PendingApproval } }
  | { kind: 'event:fileChange'; payload: { messageId: string; change: FileChangeRecord } }
  | { kind: 'event:fileChangeReview'; payload: { change: FileChangeRecord } }
  | { kind: 'event:checkpointReady'; payload: { messageId: string; checkpointUuid: string } }
  | {
      kind: 'event:assistantDone';
      payload: {
        messageId: string;
        usage?: TokenUsageSummary;
        error?: string;
        pauseNotice?: TurnPauseNotice;
      };
    }
  | {
      kind: 'event:contextCompacted';
      payload: {
        messageId?: string;
        notice: CompactionNotice;
        systemMessage?: ChatMessage;
      };
    }
  | { kind: 'event:budgetUpdated'; payload: ExecutionBudgetConfig }
  | { kind: 'event:policyUpdated'; payload: SecurityPolicyConfig }
  | { kind: 'event:thinkingPrefsUpdated'; payload: ThinkingPreferences }
  | { kind: 'event:sessionsUpdated'; payload: { sessions: SessionSummary[]; activeSessionId: string; activeSession?: SessionDetail } }
  | { kind: 'event:modelSwitched'; payload: { sessionId: string; message: ChatMessage } }
  | { kind: 'event:profilesUpdated'; payload: { profiles: ModelProfilePublic[]; activeProfileId: string | null } }
  | { kind: 'event:localeUpdated'; payload: { locale: Locale } }
  | { kind: 'event:openSettings'; payload: undefined }
  | { kind: 'event:attachSelection'; payload: undefined };

export type WebviewToExtensionMessage = RpcRequestMessage;
export type ExtensionToWebviewMessage = RpcResponseMessage | ExtensionEventMessage;
