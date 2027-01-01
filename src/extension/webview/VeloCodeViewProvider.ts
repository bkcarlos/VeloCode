import { markdownImage } from '../ide/markdownImage.js';
import { canUseProfile } from '../../shared/oauth.js';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
  ExtensionEventMessage,
  RpcMethod,
  RpcMethodMap,
  RpcRequestMessage,
  RpcResponseMessage,
} from '../../shared/protocol.js';
import { imageDimensions, imageMimeFromPath, isSvgPath } from '../../shared/images.js';
import type {
  ExecutionBudgetConfig,
  Locale,
  McpServerConfigInput,
  MemoryState,
  ModelProfilePublic,
  SessionDetail,
  SessionModel,
  SecurityPolicyConfig,
  ThinkingPreferences,
} from '../../shared/types.js';
import {
  readExecutionBudgetConfig,
  readThinkingPreferencesConfig,
  type AgentRunner,
} from '../agent/AgentRunner.js';
import type { PolicyEngine } from '../agent/PolicyEngine.js';
import type { SnapshotManager } from '../agent/SnapshotManager.js';
import { needsModelCatalog, type ProfileManager } from '../auth/ProfileManager.js';
import type { IdeContextService } from '../ide/IdeContextService.js';
import { WorkspaceLinkService } from '../ide/WorkspaceLinkService.js';
import type { MemoryManager } from '../memory/MemoryManager.js';
import { maskRecord } from '../mcp/McpConfigStore.js';
import type { McpManager } from '../mcp/McpManager.js';
import type { BackgroundProcessManager } from '../agent/BackgroundProcessManager.js';
import type { SubAgentManager } from '../agent/SubAgentManager.js';
import type { SessionManager } from '../session/SessionManager.js';
import type { Logger } from '../utils/Logger.js';

export const VIEW_ID = 'velocode.chatView';

export class VeloCodeViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | null = null;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly linkService: WorkspaceLinkService;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly profileManager: ProfileManager,
    private readonly policyEngine: PolicyEngine,
    private readonly snapshotManager: SnapshotManager,
    private readonly sessionManager: SessionManager,
    private readonly ideContextService: IdeContextService,
    private readonly agentRunner: AgentRunner,
    private readonly logger: Logger,
    private readonly memoryManager?: MemoryManager,
    private readonly mcpManager?: McpManager,
    private readonly backgroundManager?: BackgroundProcessManager,
    private readonly subAgentManager?: SubAgentManager,
  ) {
    this.linkService = new WorkspaceLinkService(() => this.ideContextService.getWorkspaceRoots());
    this.disposables.push(
      this.linkService,
      this.ideContextService.onDidChange((state) => {
        this.postEvent({ kind: 'event:ideContext', payload: state });
      }),
      // REQ-06: push review status updates (Accept/Reject/Outdated) to the webview and persist them
      this.snapshotManager.onDidChangeRecord((change) => {
        this.postEvent({ kind: 'event:fileChangeReview', payload: { change } });
        void this.sessionManager.patchFileChangeRecord(change).catch((err) => {
          this.logger.warn(`Failed to persist file review state: ${String(err)}`);
        });
      }),
      this.snapshotManager.startWatching(),
    );
    this.watchMemoryFiles();
    if (this.mcpManager) {
      this.disposables.push(
        this.mcpManager.onDidChange((state) => this.postEvent({ kind: 'event:mcpUpdated', payload: state })),
      );
    }
    if (this.backgroundManager) {
      const bg = this.backgroundManager;
      this.disposables.push(
        bg.onDidChange((processes) => this.postEvent({ kind: 'event:backgroundUpdated', payload: { processes } })),
        bg.onDidExitAbnormally((info, tail) => {
          this.postEvent({ kind: 'event:backgroundExited', payload: { info, tail } });
          void vscode.window
            .showWarningMessage(
              `VeloCode background task exited with code ${info.exitCode ?? info.signal ?? '?'}: ${info.command}`,
              'Show in VeloCode',
            )
            .then((choice) => {
              if (choice) void this.reveal();
            });
        }),
      );
    }
  }

  private requireMcp(): McpManager {
    if (!this.mcpManager) throw new Error('MCP is unavailable.');
    return this.mcpManager;
  }

  /** REQ-13: live-refresh memory when MEMORY.md / CLAUDE.md / AGENTS.md / .velo/rules change */
  private watchMemoryFiles(): void {
    if (!this.memoryManager || !vscode.workspace.createFileSystemWatcher) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        this.memoryManager?.invalidate();
        void this.agentRunner.emitMemoryState();
      }, 200);
    };
    const localFiles = new vscode.RelativePattern(this.memoryManager.projectsDir, '*/MEMORY.md');
    this.disposables.push({ dispose: () => { if (timer) clearTimeout(timer); } });
    for (const glob of [localFiles, '**/{CLAUDE.md,AGENTS.md}', '**/.velo/rules/*.md']) {
      const w = vscode.workspace.createFileSystemWatcher(glob);
      this.disposables.push(w, w.onDidChange(refresh), w.onDidCreate(refresh), w.onDidDelete(refresh));
    }
  }

  private async memoryState(): Promise<MemoryState> {
    if (!this.memoryManager) {
      return { items: [], sessionExcluded: [] };
    }
    return this.memoryManager.getState(this.sessionManager.getActiveSession()?.memoryExcluded ?? []);
  }

  private async broadcastMemory(): Promise<MemoryState> {
    const state = await this.memoryState();
    this.postEvent({ kind: 'event:memoryUpdated', payload: state });
    return state;
  }

  private requireMemory(): MemoryManager {
    if (!this.memoryManager) throw new Error('Memory is unavailable.');
    return this.memoryManager;
  }

  postEvent(event: ExtensionEventMessage): void {
    if (!this.view) {
      return;
    }
    void this.view.webview.postMessage(event);
  }

  async reveal(): Promise<void> {
    if (this.view) {
      this.view.show(true);
    } else {
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    }
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview'),
        vscode.Uri.joinPath(this.extensionUri, 'media'),
      ],
    };

    webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(
      async (message: RpcRequestMessage) => {
        if (!message || message.kind !== 'rpc:request') {
          return;
        }
        await this.handleRpcRequest(message);
      },
      undefined,
      this.disposables,
    );

    webviewView.onDidDispose(() => {
      this.view = null;
    });
  }

  private async handleRpcRequest(req: RpcRequestMessage): Promise<void> {
    const reply = (res: RpcResponseMessage) => {
      void this.view?.webview.postMessage(res);
    };

    try {
      const data = await this.dispatchRpc(req.method, req.params);
      reply({ kind: 'rpc:response', id: req.id, ok: true, data });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`RPC ${req.method} failed`, error);
      reply({ kind: 'rpc:response', id: req.id, ok: false, error: msg });
    }
  }

  private resetSessionPermissions(): void {
    this.policyEngine.clearSessionApprovals();
    this.postEvent({ kind: 'event:policyUpdated', payload: this.policyEngine.getConfig() });
  }

  private readLocale(): Locale {
    const raw = vscode.workspace.getConfiguration('velocode').get<string>('locale', 'en');
    return raw === 'zh-CN' ? 'zh-CN' : 'en';
  }

  private async restoreSessionModel(session: SessionDetail): Promise<ModelProfilePublic[]> {
    const profiles = await this.profileManager.listPublicProfiles();
    const active = profiles.find(p => p.id === this.profileManager.getActiveProfileId());
    let saved = session.selectedModel;
    if (!saved) {
      // Older sessions only stored the profile name on assistant messages.
      const last = [...session.messages].reverse().find(m => m.role === 'assistant' && m.modelId);
      const matches = last && profiles.filter(p => last.profileId ? p.id === last.profileId : p.name === last.profileName);
      if (last?.modelId && matches?.length === 1) {
        saved = { profileId: matches[0].id, modelId: last.modelId };
      } else if (active?.modelId) {
        saved = { profileId: active.id, modelId: active.modelId };
      }
    }
    if (!saved || this.sessionManager.getActiveSession() !== session) return profiles;
    const target = profiles.find(p => p.id === saved.profileId);
    if (!target || !canUseProfile(target) || (target.protocol === 'oauth-chatgpt' &&
        !target.availableModels?.some(m => m.id === saved.modelId))) return profiles;
    if (!session.selectedModel) await this.sessionManager.rememberModel(saved);
    if (active?.id === target.id && active.modelId === saved.modelId) return profiles;
    const res = await this.profileManager.selectModel(target.id, saved.modelId);
    this.postEvent({ kind: 'event:profilesUpdated', payload: res });
    return res.profiles;
  }

  private async publishSelection(state: { profiles: ModelProfilePublic[]; activeProfileId: string | null }): Promise<void> {
    this.postEvent({ kind: 'event:profilesUpdated', payload: state });
    const session = this.sessionManager.getActiveSession();
    const active = state.profiles.find(p => p.id === state.activeProfileId);
    if (!session || !active?.modelId) return;
    const from = session.selectedModel;
    const to = { profileId: active.id, modelId: active.modelId };
    const label = (model: SessionModel) => {
      if (from?.profileId === to.profileId) return model.modelId;
      const name = state.profiles.find(p => p.id === model.profileId)?.name;
      return name ? `${name} / ${model.modelId}` : model.modelId;
    };
    const prefix = this.readLocale() === 'zh-CN' ? '模型已切换：' : 'Model switched: ';
    const message = await this.sessionManager.rememberModel(to, from && `${prefix}${label(from)} → ${label(to)}`);
    if (message) {
      this.postEvent({ kind: 'event:modelSwitched', payload: { sessionId: session.id, message } });
      this.postEvent({ kind: 'event:sessionsUpdated', payload: {
        sessions: await this.sessionManager.listSessions(), activeSessionId: session.id,
      } });
    }
  }

  private async dispatchRpc<M extends RpcMethod>(
    method: M,
    params: RpcMethodMap[M]['params'],
  ): Promise<RpcMethodMap[M]['result']> {
    switch (method) {
      case 'bootstrap': {
        const { sessions, activeSession } = await this.sessionManager.loadOrCreateActiveSession();
        const profiles = await this.restoreSessionModel(activeSession);

        // Refresh missing catalogs and migrate legacy ChatGPT catalogs without window metadata.
        const profilesNeedingModels = profiles.filter(
          (p) => canUseProfile(p) && needsModelCatalog(p),
        );
        if (profilesNeedingModels.length > 0) {
          void Promise.allSettled(
            profilesNeedingModels.map((p) => this.profileManager.fetchModels(p.id)),
          ).then(async () => {
            const refreshed = await this.profileManager.listPublicProfiles();
            this.postEvent({
              kind: 'event:profilesUpdated',
              payload: {
                profiles: refreshed,
                activeProfileId: this.profileManager.getActiveProfileId(),
              },
            });
          });
        }

        return {
          locale: this.readLocale(),
          profiles,
          activeProfileId: this.profileManager.getActiveProfileId(),
          securityPolicy: this.policyEngine.getConfig(),
          executionBudget: readExecutionBudgetConfig(),
          thinkingPreferences: readThinkingPreferencesConfig(),
          ideContext: this.ideContextService.getState(),
          sessions,
          activeSession,
          isRunning: this.agentRunner.isRunning(),
          messageQueue: this.agentRunner.getQueueState(),
          memory: await this.memoryState().catch(() => undefined),
          mcp: this.mcpManager?.getState(),
          background: this.backgroundManager?.list(),
          subAgents: this.subAgentManager?.list(),
        } as RpcMethodMap[M]['result'];
      }

      case 'chat:send': {
        const p = params as RpcMethodMap['chat:send']['params'];
        const result = await this.agentRunner.submitMessage(p.text, p.context, p.images);
        return result as RpcMethodMap[M]['result'];
      }

      case 'chat:steer': {
        const p = params as RpcMethodMap['chat:steer']['params'];
        const result = await this.agentRunner.steer(p.text, p.context);
        return result as RpcMethodMap[M]['result'];
      }

      case 'queue:steer': {
        const { id } = params as RpcMethodMap['queue:steer']['params'];
        return this.agentRunner.steerQueuedMessage(id) as RpcMethodMap[M]['result'];
      }
      case 'queue:update': {
        const p = params as RpcMethodMap['queue:update']['params'];
        return this.agentRunner.updateQueuedMessage(p.id, p.text) as RpcMethodMap[M]['result'];
      }

      case 'queue:remove': {
        const p = params as RpcMethodMap['queue:remove']['params'];
        const { removed, state } = this.agentRunner.removeQueuedMessage(p.id);
        const publicRemoved = removed
          ? {
              id: removed.id,
              text: removed.text,
              context: removed.context,
              contextLabels: removed.contextLabels,
              images: removed.images,
              createdAt: removed.createdAt,
            }
          : undefined;
        return { removed: publicRemoved, state } as RpcMethodMap[M]['result'];
      }

      case 'queue:reorder': {
        const p = params as RpcMethodMap['queue:reorder']['params'];
        return this.agentRunner.reorderQueue(p.orderedIds) as RpcMethodMap[M]['result'];
      }

      case 'queue:resume': {
        return (await this.agentRunner.resumeQueue()) as RpcMethodMap[M]['result'];
      }

      case 'queue:pause': {
        return this.agentRunner.pauseQueue() as RpcMethodMap[M]['result'];
      }

      case 'queue:clear': {
        return this.agentRunner.clearQueue() as RpcMethodMap[M]['result'];
      }

      case 'chat:abort': {
        const aborted = await this.agentRunner.abort();
        return { aborted } as RpcMethodMap[M]['result'];
      }

      case 'chat:contextUsage': {
        const { modelId } = params as RpcMethodMap['chat:contextUsage']['params'];
        return await this.agentRunner.getContextUsage(modelId) as RpcMethodMap[M]['result'];
      }

      case 'chat:compact': {
        const p = params as RpcMethodMap['chat:compact']['params'];
        const res = await this.agentRunner.compactSession(p?.focus);
        return res as RpcMethodMap[M]['result'];
      }

      case 'approval:respond': {
        const p = params as RpcMethodMap['approval:respond']['params'];
        const res = this.agentRunner.respondApproval(p.requestId, p.decision);
        if (res.persistedPrefix) {
          const updated = this.policyEngine.getConfig();
          await vscode.workspace
            .getConfiguration('velocode')
            .update(
              'allowedCommandPrefixes',
              updated.allowedCommandPrefixes ?? [],
              vscode.ConfigurationTarget.Global,
            );
          this.postEvent({ kind: 'event:policyUpdated', payload: updated });
        }
        return { accepted: res.accepted } as RpcMethodMap[M]['result'];
      }

      case 'diff:open': {
        const p = params as RpcMethodMap['diff:open']['params'];
        const opened = await this.snapshotManager.openDiff(p.changeId);
        return { opened } as RpcMethodMap[M]['result'];
      }

      case 'diff:get': {
        const p = params as RpcMethodMap['diff:get']['params'];
        const detail = await this.snapshotManager.getDiffDetail(p.changeId);
        return (detail ? { available: true, detail } : { available: false }) as RpcMethodMap[M]['result'];
      }

      case 'diff:review': {
        const p = params as RpcMethodMap['diff:review']['params'];
        const res = await this.snapshotManager.reviewChange(p.changeId, p.action, p.hunkIds);
        const detail = (await this.snapshotManager.getDiffDetail(p.changeId)) ?? undefined;
        return { ...res, detail } as RpcMethodMap[M]['result'];
      }

      case 'diff:reviewTurn': {
        const p = params as RpcMethodMap['diff:reviewTurn']['params'];
        const res = await this.snapshotManager.reviewTurn(p.turnId, p.action);
        return res as RpcMethodMap[M]['result'];
      }

      case 'diff:revertFile': {
        const p = params as RpcMethodMap['diff:revertFile']['params'];
        const res = await this.snapshotManager.revertFile(p.changeId);
        if (res.reverted) {
          vscode.window.showInformationMessage(res.message);
        }
        return res as RpcMethodMap[M]['result'];
      }

      case 'diff:rewindTurn': {
        const p = params as RpcMethodMap['diff:rewindTurn']['params'];
        const res = await this.agentRunner.rewindTurn(p.turnId, p.checkpointUuid);
        if (res.rewound) {
          vscode.window.showInformationMessage(res.message);
        }
        return res as RpcMethodMap[M]['result'];
      }

      case 'profile:manageChatGPTUsage':
        return await vscode.env.openExternal(vscode.Uri.parse('https://chatgpt.com/settings/usage')) as RpcMethodMap[M]['result'];

      case 'profile:save': {
        const p = params as RpcMethodMap['profile:save']['params'];
        const res = await this.profileManager.saveProfile(p);
        await this.publishSelection(res);
        return res as RpcMethodMap[M]['result'];
      }

      case 'profile:signOut': {
        const p = params as RpcMethodMap['profile:signOut']['params'];
        const res = await this.profileManager.signOut(p.id);
        this.postEvent({ kind: 'event:profilesUpdated', payload: res });
        return res as RpcMethodMap[M]['result'];
      }

      case 'profile:delete': {
        const p = params as RpcMethodMap['profile:delete']['params'];
        const res = await this.profileManager.deleteProfile(p.id);
        this.postEvent({ kind: 'event:profilesUpdated', payload: res });
        return res as RpcMethodMap[M]['result'];
      }

      case 'profile:setActive': {
        const p = params as RpcMethodMap['profile:setActive']['params'];
        const activeProfileId = await this.profileManager.setActiveProfileId(p.id);
        const profiles = await this.profileManager.listPublicProfiles();
        await this.publishSelection({ profiles, activeProfileId });
        return { activeProfileId } as RpcMethodMap[M]['result'];
      }

      case 'profile:setContextWindowOverride': {
        if (this.agentRunner.isRunning()) throw new Error('Wait for the current turn to finish.');
        const { profileId, modelId, contextWindow } = params as RpcMethodMap['profile:setContextWindowOverride']['params'];
        const res = await this.profileManager.setContextWindowOverride(profileId, modelId, contextWindow);
        this.postEvent({ kind: 'event:profilesUpdated', payload: res });
        return res as RpcMethodMap[M]['result'];
      }

      case 'profile:setContextWindowMode': {
        if (this.agentRunner.isRunning()) throw new Error('Wait for the current turn to finish.');
        const { profileId, modelId, mode } = params as RpcMethodMap['profile:setContextWindowMode']['params'];
        const res = await this.profileManager.setContextWindowMode(profileId, modelId, mode);
        this.postEvent({ kind: 'event:profilesUpdated', payload: res });
        return res as RpcMethodMap[M]['result'];
      }

      case 'profile:selectModel': {
        const p = params as RpcMethodMap['profile:selectModel']['params'];
        const res = await this.profileManager.selectModel(p.profileId, p.modelId);
        await this.publishSelection(res);
        return res as RpcMethodMap[M]['result'];
      }

      case 'profile:fetchModels': {
        const p = params as RpcMethodMap['profile:fetchModels']['params'];
        const res = await this.profileManager.fetchModels(p.id);
        await this.publishSelection(res);
        return res as RpcMethodMap[M]['result'];
      }

      case 'profile:test': {
        const p = params as RpcMethodMap['profile:test']['params'];
        const res = await this.profileManager.testConnection(p.id);
        return res as RpcMethodMap[M]['result'];
      }

      case 'policy:update': {
        const p = params as Partial<SecurityPolicyConfig>;
        if (p.approvalMode === 'bypassPermissions') {
          const session = this.sessionManager.getActiveSession();
          const zh = this.readLocale() === 'zh-CN';
          const confirm = zh ? '仅在本会话启用' : 'Enable for this session';
          const answer = await vscode.window.showWarningMessage(
            zh ? '跳过常规权限确认？命令和文件修改可能直接执行。请仅在隔离环境中使用。'
              : 'Skip routine permission checks? Commands and edits may run without approval. Use only in an isolated environment.',
            { modal: true }, confirm,
          );
          if (answer !== confirm || !session || this.sessionManager.getActiveSession()?.id !== session.id) {
            return this.policyEngine.getConfig() as RpcMethodMap[M]['result'];
          }
          const policy = this.policyEngine.enableSessionBypass();
          this.postEvent({ kind: 'event:policyUpdated', payload: policy });
          return policy as RpcMethodMap[M]['result'];
        }
        const updated = this.policyEngine.updateConfig(p);
        const cfg = vscode.workspace.getConfiguration('velocode');
        if (p.approvalMode !== undefined) {
          await cfg.update('approvalMode', updated.approvalMode, vscode.ConfigurationTarget.Global);
        }
        if (p.customDenyPatterns !== undefined) {
          await cfg.update('customDenyPatterns', updated.customDenyPatterns, vscode.ConfigurationTarget.Global);
        }
        if (p.customAskPatterns !== undefined) {
          await cfg.update('customAskPatterns', updated.customAskPatterns, vscode.ConfigurationTarget.Global);
        }
        if (p.sensitiveFilePatterns !== undefined) {
          await cfg.update('sensitiveFilePatterns', updated.sensitiveFilePatterns, vscode.ConfigurationTarget.Global);
        }
        if (p.allowedCommandPrefixes !== undefined) {
          await cfg.update(
            'allowedCommandPrefixes',
            updated.allowedCommandPrefixes ?? [],
            vscode.ConfigurationTarget.Global,
          );
        }
        if (p.hooks !== undefined) {
          await cfg.update('toolHooks', updated.hooks ?? [], vscode.ConfigurationTarget.Global);
        }
        if (p.sandbox !== undefined) {
          await cfg.update('commandSandbox', updated.sandbox, vscode.ConfigurationTarget.Global);
        }
        if (p.enableWebTools !== undefined) {
          await cfg.update('enableWebTools', updated.enableWebTools, vscode.ConfigurationTarget.Global);
        }
        this.postEvent({ kind: 'event:policyUpdated', payload: updated });
        return updated as RpcMethodMap[M]['result'];
      }

      case 'budget:update': {
        const p = params as Partial<ExecutionBudgetConfig>;
        const cfg = vscode.workspace.getConfiguration('velocode');
        if (p.mode !== undefined) {
          await cfg.update('executionBudgetMode', p.mode, vscode.ConfigurationTarget.Global);
        }
        if (p.maxTurns !== undefined) {
          const val = Number.isFinite(p.maxTurns) && p.maxTurns > 0 ? Math.floor(p.maxTurns) : 0;
          await cfg.update('maxTurns', val, vscode.ConfigurationTarget.Global);
        }
        if (p.maxTokenBudget !== undefined) {
          const val =
            Number.isFinite(p.maxTokenBudget) && p.maxTokenBudget > 0
              ? Math.floor(p.maxTokenBudget)
              : 0;
          await cfg.update('maxTokenBudget', val, vscode.ConfigurationTarget.Global);
        }
        if (p.loopBreakerThreshold !== undefined) {
          const val = Number.isFinite(p.loopBreakerThreshold)
            ? Math.max(3, Math.min(10, Math.floor(p.loopBreakerThreshold)))
            : 4;
          await cfg.update('loopBreakerThreshold', val, vscode.ConfigurationTarget.Global);
        }
        const updated = readExecutionBudgetConfig();
        this.postEvent({ kind: 'event:budgetUpdated', payload: updated });
        return updated as RpcMethodMap[M]['result'];
      }

      case 'thinking:update': {
        const p = params as Partial<ThinkingPreferences>;
        const cfg = vscode.workspace.getConfiguration('velocode');
        if (p.reasoningEffort !== undefined) {
          await cfg.update('reasoningEffort', p.reasoningEffort, vscode.ConfigurationTarget.Global);
        }
        if (p.displayMode !== undefined) {
          await cfg.update('thinkingDisplayMode', p.displayMode, vscode.ConfigurationTarget.Global);
        }
        const updated = readThinkingPreferencesConfig();
        this.postEvent({ kind: 'event:thinkingPrefsUpdated', payload: updated });
        return updated as RpcMethodMap[M]['result'];
      }

      case 'locale:update': {
        const p = params as RpcMethodMap['locale:update']['params'];
        const nextLocale: Locale = p.locale === 'zh-CN' ? 'zh-CN' : 'en';
        await vscode.workspace
          .getConfiguration('velocode')
          .update('locale', nextLocale, vscode.ConfigurationTarget.Global);
        this.postEvent({ kind: 'event:localeUpdated', payload: { locale: nextLocale } });
        return { locale: nextLocale } as RpcMethodMap[M]['result'];
      }

      case 'session:new': {
        this.resetSessionPermissions();
        this.agentRunner.clearQueue();
        const activeSession = await this.sessionManager.createSession();
        await this.restoreSessionModel(activeSession);
        const sessions = await this.sessionManager.listSessions();
        return { sessions, activeSession } as RpcMethodMap[M]['result'];
      }

      case 'session:list': {
        const p = params as RpcMethodMap['session:list']['params'];
        const sessions = await this.sessionManager.listSessions({
          scope: p?.scope ?? 'workspace',
          includeArchived: p?.includeArchived ?? false,
        });
        return { sessions } as RpcMethodMap[M]['result'];
      }

      case 'session:search': {
        const p = params as RpcMethodMap['session:search']['params'];
        const results = await this.sessionManager.fullTextSearch(p.query, {
          scope: p.scope ?? 'workspace',
          includeArchived: p.includeArchived ?? false,
          limit: p.limit ?? 25,
        });
        return { results } as RpcMethodMap[M]['result'];
      }

      case 'session:select': {
        const p = params as RpcMethodMap['session:select']['params'];
        this.resetSessionPermissions();
        this.agentRunner.clearQueue();
        const activeSession = await this.sessionManager.selectSession(p.id, p.workspaceKey);
        await this.restoreSessionModel(activeSession);
        return { activeSession } as RpcMethodMap[M]['result'];
      }

      case 'session:fork': {
        const p = params as RpcMethodMap['session:fork']['params'];
        this.resetSessionPermissions();
        this.agentRunner.clearQueue();
        const res = await this.sessionManager.forkSession(p?.id, p?.upToMessageId, p?.workspaceKey);
        await this.restoreSessionModel(res.activeSession);
        return res as RpcMethodMap[M]['result'];
      }

      case 'session:rename': {
        const p = params as RpcMethodMap['session:rename']['params'];
        const res = await this.sessionManager.renameSession(p.id, p.title, p.workspaceKey);
        return res as RpcMethodMap[M]['result'];
      }

      case 'session:pin': {
        const p = params as RpcMethodMap['session:pin']['params'];
        const sessions = await this.sessionManager.setSessionPinned(p.id, p.pinned, p.workspaceKey);
        return { sessions } as RpcMethodMap[M]['result'];
      }

      case 'session:archive': {
        const p = params as RpcMethodMap['session:archive']['params'];
        const sessions = await this.sessionManager.setSessionArchived(p.id, p.archived, p.workspaceKey);
        return { sessions } as RpcMethodMap[M]['result'];
      }

      case 'session:delete': {
        const p = params as RpcMethodMap['session:delete']['params'];
        const previousId = this.sessionManager.getActiveSession()?.id;
        const res = await this.sessionManager.deleteSession(p.id, p.workspaceKey);
        if (previousId !== res.activeSession?.id) this.resetSessionPermissions();
        await this.restoreSessionModel(res.activeSession);
        return res as RpcMethodMap[M]['result'];
      }

      case 'session:deleteBatch': {
        const p = params as RpcMethodMap['session:deleteBatch']['params'];
        const previousId = this.sessionManager.getActiveSession()?.id;
        const res = await this.sessionManager.deleteSessions(p.items ?? []);
        if (previousId !== res.activeSession?.id) this.resetSessionPermissions();
        await this.restoreSessionModel(res.activeSession);
        return res as RpcMethodMap[M]['result'];
      }

      case 'session:export': {
        const p = params as RpcMethodMap['session:export']['params'];
        const exported = await this.sessionManager.exportSession(p.id, p.format, p.workspaceKey);
        if (!exported) {
          return { exported: false, message: 'Session not found.' } as RpcMethodMap[M]['result'];
        }
        const root = this.ideContextService.getWorkspaceRoot();
        const defaultUri = root
          ? vscode.Uri.file(path.join(root, exported.filename))
          : vscode.Uri.file(exported.filename);
        const filters: Record<string, string[]> =
          p.format === 'json'
            ? { JSON: ['json'] }
            : { Markdown: ['md'] };
        const dest = await vscode.window.showSaveDialog({
          defaultUri,
          filters,
          saveLabel: 'Export Conversation',
        });
        if (!dest) {
          return { exported: false } as RpcMethodMap[M]['result'];
        }
        await fs.writeFile(dest.fsPath, exported.content, 'utf8');
        void vscode.window.showInformationMessage(`Exported conversation to ${dest.fsPath}`);
        return { exported: true, filePath: dest.fsPath } as RpcMethodMap[M]['result'];
      }

      case 'ide:searchFiles': {
        const p = params as RpcMethodMap['ide:searchFiles']['params'];
        const files = await this.ideContextService.searchWorkspaceFiles(p.query);
        return { files } as RpcMethodMap[M]['result'];
      }

      case 'ide:checkPaths': {
        const p = params as RpcMethodMap['ide:checkPaths']['params'];
        const results = await this.linkService.checkPaths(p.paths ?? []);
        return { results } as RpcMethodMap[M]['result'];
      }

      case 'ide:openFile': {
        const p = params as RpcMethodMap['ide:openFile']['params'];
        const res = await this.linkService.openFile(p);
        return res as RpcMethodMap[M]['result'];
      }

      case 'ide:readImage': {
        const p = params as RpcMethodMap['ide:readImage']['params'];
        if (p.markdown) {
          const image = await markdownImage(p.path, this.ideContextService.getWorkspaceRoots(), this.agentRunner.sessionTools());
          return (image ?? { error: 'Image preview unavailable.' }) as RpcMethodMap[M]['result'];
        }
        const resolved = await this.linkService.resolvePath(p.path);
        if (p.toolUseId) {
          const history = this.sessionManager.getActiveSession()?.agentMessages ?? [];
          for (const raw of history) {
            const entry = raw as { role?: string; toolCallId?: string; toolName?: string;
              details?: { image?: { filePath?: string } }; content?: Array<{ type: string; data?: string; mimeType?: string }> } | null;
            if (entry?.role !== 'toolResult' || entry.toolName !== 'Read' || entry.toolCallId !== p.toolUseId ||
                entry.details?.image?.filePath !== p.path || !Array.isArray(entry.content)) continue;
            const img = entry.content.find(block => block.type === 'image');
            if (img?.data && img.mimeType && img.mimeType === imageMimeFromPath(p.path)) {
              if (p.digest && crypto.createHash('sha256').update(img.data, 'base64').digest('hex') !== p.digest) continue;
              return { dataUrl: `data:${img.mimeType};base64,${img.data}` } as RpcMethodMap[M]['result'];
            }
          }
        }
        if (!resolved.exists || !resolved.resolvedPath || resolved.isDirectory) {
          return { error: 'Image not found in workspace.' } as RpcMethodMap[M]['result'];
        }
        const mime = imageMimeFromPath(resolved.resolvedPath) ?? (isSvgPath(resolved.resolvedPath) ? 'image/svg+xml' : undefined);
        if (!mime) return { error: 'Unsupported image type.' } as RpcMethodMap[M]['result'];
        const buf = await fs.readFile(resolved.resolvedPath);
        if (buf.length > 15 * 1024 * 1024) {
          return { error: 'Image is too large to preview.', bytes: buf.length } as RpcMethodMap[M]['result'];
        }
        if (p.digest && crypto.createHash('sha256').update(buf).digest('hex') !== p.digest) {
          return { error: 'Image changed since this read.' } as RpcMethodMap[M]['result'];
        }
        const dims = mime === 'image/svg+xml' ? undefined : imageDimensions(buf);
        return {
          dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
          width: dims?.width,
          height: dims?.height,
          bytes: buf.length,
        } as RpcMethodMap[M]['result'];
      }

      case 'ide:readRange': {
        const p = params as RpcMethodMap['ide:readRange']['params'];
        const res = await this.ideContextService.readRange(p.path, p.startLine, p.endLine);
        return res as RpcMethodMap[M]['result'];
      }

      case 'memory:list': {
        this.memoryManager?.invalidate();
        return (await this.memoryState()) as RpcMethodMap[M]['result'];
      }

      case 'memory:add': {
        const p = params as RpcMethodMap['memory:add']['params'];
        await this.requireMemory().add(p.content);
        return (await this.broadcastMemory()) as RpcMethodMap[M]['result'];
      }

      case 'memory:update': {
        const p = params as RpcMethodMap['memory:update']['params'];
        await this.requireMemory().update(p.id, { content: p.content, enabled: p.enabled });
        return (await this.broadcastMemory()) as RpcMethodMap[M]['result'];
      }

      case 'memory:delete': {
        const p = params as RpcMethodMap['memory:delete']['params'];
        await this.requireMemory().remove(p.id);
        return (await this.broadcastMemory()) as RpcMethodMap[M]['result'];
      }

      case 'memory:setSessionExcluded': {
        const p = params as RpcMethodMap['memory:setSessionExcluded']['params'];
        const current = new Set(this.sessionManager.getActiveSession()?.memoryExcluded ?? []);
        if (p.excluded) current.add(p.id);
        else current.delete(p.id);
        await this.sessionManager.setMemoryExcluded(Array.from(current));
        return (await this.broadcastMemory()) as RpcMethodMap[M]['result'];
      }

      case 'memory:openSource': {
        const p = params as RpcMethodMap['memory:openSource']['params'];
        const mm = this.requireMemory();
        let target: { path: string; line?: number } | undefined;
        if (p.id) {
          target = await mm.resolveSourcePath(p.id);
        } else {
          const file = await mm.ensureFile();
          if (file) target = { path: file };
        }
        if (!target) return { opened: false } as RpcMethodMap[M]['result'];
        const line = Math.max(0, (target.line ?? 1) - 1);
        await vscode.window.showTextDocument(vscode.Uri.file(target.path), {
          preview: true,
          selection: new vscode.Range(line, 0, line, 0),
        });
        return { opened: true } as RpcMethodMap[M]['result'];
      }

      case 'memory:undoNotice': {
        const p = params as RpcMethodMap['memory:undoNotice']['params'];
        await this.requireMemory().remove(p.itemId);
        await this.sessionManager.updateMessage(p.messageId, (msg) => {
          const notice = msg.memoryNotices?.find((n) => n.itemId === p.itemId);
          if (notice) notice.undone = true;
        });
        return (await this.broadcastMemory()) as RpcMethodMap[M]['result'];
      }

      case 'memory:editNotice': {
        const p = params as RpcMethodMap['memory:editNotice']['params'];
        const updated = await this.requireMemory().update(p.itemId, { content: p.content });
        await this.sessionManager.updateMessage(p.messageId, (msg) => {
          const notice = msg.memoryNotices?.find((n) => n.itemId === p.itemId);
          if (notice && updated) {
            notice.itemId = updated.id;
            notice.content = updated.content;
          }
        });
        const state = await this.broadcastMemory();
        return { state, itemId: updated?.id } as RpcMethodMap[M]['result'];
      }

      case 'mcp:list': {
        const mcp = this.requireMcp();
        await mcp.start();
        return mcp.getState() as RpcMethodMap[M]['result'];
      }

      case 'mcp:saveServer': {
        const p = params as RpcMethodMap['mcp:saveServer']['params'];
        await this.requireMcp().saveServer(p.scope, p.server, p.originalName);
        return this.requireMcp().getState() as RpcMethodMap[M]['result'];
      }

      case 'mcp:deleteServer': {
        const p = params as RpcMethodMap['mcp:deleteServer']['params'];
        await this.requireMcp().deleteServer(p.name, p.scope);
        return this.requireMcp().getState() as RpcMethodMap[M]['result'];
      }

      case 'mcp:toggleServer': {
        const p = params as RpcMethodMap['mcp:toggleServer']['params'];
        await this.requireMcp().setServerEnabled(p.name, p.scope, p.enabled);
        return this.requireMcp().getState() as RpcMethodMap[M]['result'];
      }

      case 'mcp:reconnect': {
        const p = params as RpcMethodMap['mcp:reconnect']['params'];
        await this.requireMcp().reconnect(p.name, p.scope);
        return this.requireMcp().getState() as RpcMethodMap[M]['result'];
      }

      case 'mcp:toggleTool': {
        const p = params as RpcMethodMap['mcp:toggleTool']['params'];
        await this.requireMcp().setToolEnabled(p.name, p.scope, p.tool, p.enabled);
        return this.requireMcp().getState() as RpcMethodMap[M]['result'];
      }

      case 'mcp:setAutoApprove': {
        const p = params as RpcMethodMap['mcp:setAutoApprove']['params'];
        await this.requireMcp().setAutoApprove(p.name, p.scope, p.tool, p.autoApprove);
        return this.requireMcp().getState() as RpcMethodMap[M]['result'];
      }

      case 'mcp:getServerConfig': {
        const p = params as RpcMethodMap['mcp:getServerConfig']['params'];
        const found = await this.requireMcp().store.find(p.name, p.scope);
        if (!found) return { server: undefined } as RpcMethodMap[M]['result'];
        const server: McpServerConfigInput = {
          name: found.name,
          type: found.type,
          command: found.command,
          args: found.args,
          env: maskRecord(found.env),
          cwd: found.cwd,
          url: found.url,
          headers: maskRecord(found.headers),
          disabled: found.disabled,
        };
        return { server } as RpcMethodMap[M]['result'];
      }

      case 'mcp:openConfig': {
        const p = params as RpcMethodMap['mcp:openConfig']['params'];
        const file = await this.requireMcp().store.ensureFile(p.scope);
        await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
        return { opened: true } as RpcMethodMap[M]['result'];
      }

      case 'bg:list': {
        return { processes: this.backgroundManager?.list() ?? [] } as RpcMethodMap[M]['result'];
      }

      case 'bg:logs': {
        const p = params as RpcMethodMap['bg:logs']['params'];
        const res = this.backgroundManager?.readLogs(p.id, { lines: p.lines ?? 300 }) ?? { text: '' };
        return res as RpcMethodMap[M]['result'];
      }

      case 'bg:kill': {
        const p = params as RpcMethodMap['bg:kill']['params'];
        return { killed: this.backgroundManager?.kill(p.id) ?? false } as RpcMethodMap[M]['result'];
      }

      case 'bg:restart': {
        const p = params as RpcMethodMap['bg:restart']['params'];
        return { info: await this.backgroundManager?.restart(p.id) } as RpcMethodMap[M]['result'];
      }

      case 'bg:remove': {
        const p = params as RpcMethodMap['bg:remove']['params'];
        return { removed: this.backgroundManager?.remove(p.id) ?? false } as RpcMethodMap[M]['result'];
      }

      case 'bg:openPort': {
        const p = params as RpcMethodMap['bg:openPort']['params'];
        const port = Math.floor(Number(p.port));
        if (!Number.isFinite(port) || port < 1 || port > 65535) {
          return { opened: false } as RpcMethodMap[M]['result'];
        }
        const opened = await vscode.env.openExternal(vscode.Uri.parse(`http://localhost:${port}`));
        return { opened } as RpcMethodMap[M]['result'];
      }

      case 'bash:moveToBackground': {
        const p = params as RpcMethodMap['bash:moveToBackground']['params'];
        const id = this.agentRunner.moveToBackground(p.toolUseId);
        return { moved: Boolean(id), id } as RpcMethodMap[M]['result'];
      }

      case 'subagent:list': {
        return { subAgents: this.subAgentManager?.list() ?? [] } as RpcMethodMap[M]['result'];
      }

      case 'subagent:setPaused': {
        const p = params as RpcMethodMap['subagent:setPaused']['params'];
        return { updated: this.subAgentManager?.setPaused(p.id, p.paused) ?? false } as RpcMethodMap[M]['result'];
      }

      case 'subagent:cancel': {
        const p = params as RpcMethodMap['subagent:cancel']['params'];
        return { cancelled: this.subAgentManager?.cancel(p.id) ?? false } as RpcMethodMap[M]['result'];
      }

      case 'subagent:merge': {
        const p = params as RpcMethodMap['subagent:merge']['params'];
        const res =
          (await this.subAgentManager?.mergeWorktree(p.id)) ?? {
            merged: false,
            files: [],
            message: 'Sub-agent manager unavailable.',
          };
        return res as RpcMethodMap[M]['result'];
      }

      case 'subagent:discard': {
        const p = params as RpcMethodMap['subagent:discard']['params'];
        const discarded = (await this.subAgentManager?.discardWorktree(p.id)) ?? false;
        return { discarded } as RpcMethodMap[M]['result'];
      }

      case 'subagent:clear': {
        return { subAgents: this.subAgentManager?.clearFinished() ?? [] } as RpcMethodMap[M]['result'];
      }

      default:
        throw new Error(`Unknown RPC method: ${String(method)}`);
    }
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'assets', 'index.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'assets', 'index.css'),
    );

    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} data: https:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}' ${webview.cspSource}`,
    ].join('; ');

    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <link rel="stylesheet" href="${styleUri}" />
    <title>VeloCode</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
