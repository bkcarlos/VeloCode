import * as vscode from 'vscode';
import { DEFAULT_SECURITY_POLICY } from '../shared/defaults.js';
import type {
  ApprovalMode,
  CommandSandboxConfig,
  Locale,
  SecurityPolicyConfig,
  ToolHookConfig,
} from '../shared/types.js';
import {
  AgentRunner,
  readExecutionBudgetConfig,
  readThinkingPreferencesConfig,
} from './agent/AgentRunner.js';
import { PolicyEngine } from './agent/PolicyEngine.js';
import { SnapshotManager } from './agent/SnapshotManager.js';
import { ProfileManager } from './auth/ProfileManager.js';
import { IdeContextService } from './ide/IdeContextService.js';
import { MemoryManager } from './memory/MemoryManager.js';
import { McpConfigStore } from './mcp/McpConfigStore.js';
import { McpManager } from './mcp/McpManager.js';
import { BackgroundProcessManager } from './agent/BackgroundProcessManager.js';
import { SubAgentManager } from './agent/SubAgentManager.js';

let backgroundManagerRef: BackgroundProcessManager | null = null;
let subAgentManagerRef: SubAgentManager | null = null;
import { SessionManager } from './session/SessionManager.js';
import { installScopedDirectFetch, uninstallScopedDirectFetch } from './utils/httpClient.js';
import { Logger } from './utils/Logger.js';
import { VeloCodeViewProvider, VIEW_ID } from './webview/VeloCodeViewProvider.js';

function readPolicyFromSettings(): SecurityPolicyConfig {
  const cfg = vscode.workspace.getConfiguration('velocode');
  return {
    approvalMode: cfg.get<ApprovalMode>('approvalMode', DEFAULT_SECURITY_POLICY.approvalMode),
    customDenyPatterns: cfg.get<string[]>('customDenyPatterns', DEFAULT_SECURITY_POLICY.customDenyPatterns),
    customAskPatterns: cfg.get<string[]>('customAskPatterns', DEFAULT_SECURITY_POLICY.customAskPatterns),
    sensitiveFilePatterns: cfg.get<string[]>(
      'sensitiveFilePatterns',
      DEFAULT_SECURITY_POLICY.sensitiveFilePatterns,
    ),
    allowedCommandPrefixes: cfg.get<string[]>(
      'allowedCommandPrefixes',
      DEFAULT_SECURITY_POLICY.allowedCommandPrefixes ?? [],
    ),
    hooks: cfg.get<ToolHookConfig[]>('toolHooks', DEFAULT_SECURITY_POLICY.hooks ?? []),
    sandbox: cfg.get<CommandSandboxConfig>(
      'commandSandbox',
      DEFAULT_SECURITY_POLICY.sandbox ?? { enabled: false, allowNetwork: true },
    ),
    enableWebTools: cfg.get<boolean>('enableWebTools', true),
  };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const logger = new Logger('VeloCode');
  logger.info('Activating VeloCode extension...');
  const httpCfg = vscode.workspace.getConfiguration('http');
  logger.info(
    `Network env: http.proxy=${JSON.stringify(httpCfg.get<string>('proxy') || '')}, http.proxySupport=${JSON.stringify(httpCfg.get<string>('proxySupport') || '')}, HTTPS_PROXY=${JSON.stringify(process.env.HTTPS_PROXY || process.env.https_proxy || '')}`,
  );

  installScopedDirectFetch();

  const ideContextService = new IdeContextService();
  const profileManager = new ProfileManager(context, logger);
  const policyEngine = new PolicyEngine(readPolicyFromSettings());
  const snapshotManager = new SnapshotManager();
  const sessionManager = new SessionManager(context, ideContextService.getWorkspaceRoot());
  const memoryManager = new MemoryManager({
    getRoots: () => ideContextService.getWorkspaceRoots(),
    userDir: vscode.Uri.joinPath(context.globalStorageUri, 'memory').fsPath,
    projectStore: context.workspaceState,
    userStore: context.globalState,
  });
  const initializeProjectMemory = async () => {
    try {
      await memoryManager.ensureFile('project');
    } catch (error) {
      logger.warn(`Could not initialize project memory: ${String(error)}`);
    }
  };
  await initializeProjectMemory();
  const mcpManager = new McpManager(
    new McpConfigStore(vscode.Uri.joinPath(context.globalStorageUri, 'mcp.json').fsPath, () =>
      ideContextService.getWorkspaceRoot(),
    ),
    () => ideContextService.getWorkspaceRoot(),
    String((context.extension?.packageJSON as { version?: string } | undefined)?.version ?? '0.0.0'),
  );

  let viewProvider: VeloCodeViewProvider | null = null;

  const agentRunner = new AgentRunner(
    profileManager,
    policyEngine,
    snapshotManager,
    sessionManager,
    ideContextService,
    logger,
    (event) => viewProvider?.postEvent(event),
  );
  agentRunner.setMemoryManager(memoryManager);
  agentRunner.setMcpManager(mcpManager);
  const backgroundManager = new BackgroundProcessManager();
  agentRunner.setBackgroundManager(backgroundManager);
  const subAgentManager = new SubAgentManager((subAgents) => {
    viewProvider?.postEvent({ kind: 'event:subAgentsUpdated', payload: { subAgents } });
  });
  agentRunner.setSubAgentManager(subAgentManager);

  viewProvider = new VeloCodeViewProvider(
    context.extensionUri,
    profileManager,
    policyEngine,
    snapshotManager,
    sessionManager,
    ideContextService,
    agentRunner,
    logger,
    memoryManager,
    mcpManager,
    backgroundManager,
    subAgentManager,
  );

  // REQ-15: connect MCP servers in the background and hot-reload when config files change
  void mcpManager.start().catch((err) => logger.warn(`[mcp] Failed to start: ${String(err)}`));
  let mcpReloadTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleMcpReload = () => {
    if (mcpReloadTimer) clearTimeout(mcpReloadTimer);
    mcpReloadTimer = setTimeout(() => void mcpManager.reload(), 300);
  };
  const mcpWatchers = [
    vscode.workspace.createFileSystemWatcher('**/{.velo/mcp.json,.mcp.json}'),
    vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(context.globalStorageUri, 'mcp.json')),
  ];
  for (const w of mcpWatchers) {
    context.subscriptions.push(w, w.onDidChange(scheduleMcpReload), w.onDidCreate(scheduleMcpReload), w.onDidDelete(scheduleMcpReload));
  }
  context.subscriptions.push({ dispose: () => void mcpManager.dispose() });
  // REQ-04 & REQ-05: never leave orphaned dev servers or temporary git worktrees behind
  context.subscriptions.push({ dispose: () => backgroundManager.dispose() });
  context.subscriptions.push({ dispose: () => void subAgentManager.dispose() });
  backgroundManagerRef = backgroundManager;
  subAgentManagerRef = subAgentManager;

  context.subscriptions.push(
    logger,
    ideContextService,
    snapshotManager,
    snapshotManager.registerProvider(),
    context.secrets.onDidChange(async ({ key }) => {
      if (!key.startsWith('velocode.secret.oauth-chatgpt.')) return;
      const profiles = await profileManager.listPublicProfiles();
      viewProvider?.postEvent({
        kind: 'event:profilesUpdated',
        payload: { profiles, activeProfileId: profileManager.getActiveProfileId() },
      });
    }),
    viewProvider,
    vscode.window.registerWebviewViewProvider(VIEW_ID, viewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('velocode')) {
        const { approvalMode, ...settings } = readPolicyFromSettings();
        const updatedPolicy = policyEngine.updateConfig(
          e.affectsConfiguration('velocode.approvalMode') ? { ...settings, approvalMode } : settings,
        );
        viewProvider?.postEvent({
          kind: 'event:policyUpdated',
          payload: updatedPolicy,
        });
      }
      if (
        e.affectsConfiguration('velocode.executionBudgetMode') ||
        e.affectsConfiguration('velocode.maxTurns') ||
        e.affectsConfiguration('velocode.maxTokenBudget') ||
        e.affectsConfiguration('velocode.loopBreakerThreshold')
      ) {
        viewProvider?.postEvent({
          kind: 'event:budgetUpdated',
          payload: readExecutionBudgetConfig(),
        });
      }
      if (
        e.affectsConfiguration('velocode.reasoningEffort') ||
        e.affectsConfiguration('velocode.thinkingDisplayMode')
      ) {
        viewProvider?.postEvent({
          kind: 'event:thinkingPrefsUpdated',
          payload: readThinkingPreferencesConfig(),
        });
      }
      if (e.affectsConfiguration('velocode.locale')) {
        const raw = vscode.workspace.getConfiguration('velocode').get<string>('locale', 'en');
        const nextLocale: Locale = raw === 'zh-CN' ? 'zh-CN' : 'en';
        viewProvider?.postEvent({
          kind: 'event:localeUpdated',
          payload: { locale: nextLocale },
        });
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      sessionManager.setWorkspaceRoot(ideContextService.getWorkspaceRoot());
      memoryManager.invalidate();
      void initializeProjectMemory().then(() => agentRunner.emitMemoryState());
      void mcpManager.reload();
      if (backgroundManager.runningCount() > 0) {
        backgroundManager.killAll();
        void vscode.window.showInformationMessage('VeloCode stopped background tasks because the workspace changed.');
      }
    }),
    vscode.commands.registerCommand('velocode.openChat', async () => {
      await viewProvider?.reveal();
    }),
    vscode.commands.registerCommand('velocode.newSession', async () => {
      await viewProvider?.reveal();
      policyEngine.clearSessionApprovals();
      viewProvider?.postEvent({ kind: 'event:policyUpdated', payload: policyEngine.getConfig() });
      const activeSession = await sessionManager.createSession();
      const activeId = profileManager.getActiveProfileId();
      const profile = (await profileManager.listPublicProfiles()).find(p => p.id === activeId);
      if (profile?.modelId) await sessionManager.rememberModel({ profileId: profile.id, modelId: profile.modelId });
      const sessions = await sessionManager.listSessions();
      viewProvider?.postEvent({
        kind: 'event:sessionsUpdated',
        payload: { sessions, activeSessionId: activeSession.id, activeSession },
      });
    }),
    vscode.commands.registerCommand('velocode.addSelectionToChat', async () => {
      await viewProvider?.reveal();
      viewProvider?.postEvent({ kind: 'event:ideContext', payload: ideContextService.getState() });
      viewProvider?.postEvent({ kind: 'event:attachSelection', payload: undefined });
    }),
    vscode.commands.registerCommand('velocode.openSettings', async () => {
      await viewProvider?.reveal();
      viewProvider?.postEvent({ kind: 'event:openSettings', payload: undefined });
    }),
  );

  logger.info('VeloCode extension activated.');
}

export async function deactivate(): Promise<void> {
  backgroundManagerRef?.killAll();
  await subAgentManagerRef?.dispose();
  uninstallScopedDirectFetch();
}
