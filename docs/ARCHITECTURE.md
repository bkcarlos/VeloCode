# VeloCode 技术架构与分阶段开发方案

> **项目定位**：基于 **Pi Agent SDK**（`@mariozechner/pi-agent-core` + `@mariozechner/pi-ai`）构建的轻量级 VS Code AI 编程插件，主打 **原生多协议多源接入**、**编程式零打扰免弹窗审批**、以及 **原生分屏开发体验**。
> **技术栈**：Extension Host（TypeScript + Node.js 22 + esbuild）+ Webview UI（Vue 3 + Vite + TypeScript + Tailwind CSS）。

---

## 1. 总体系统架构

VeloCode 采用三层隔离架构：
1. **Webview 表现层（Vue 3 + Vite）**：极简分屏布局、rAF 批处理增量流式渲染、Markdown/代码高亮、会话内多模型切换器、内联高危确认卡片、改动文件 Diff/回滚控制栏、会话 Resume/Fork 切换与设置抽屉。
2. **Extension Host 控制层（TypeScript）**：类型化 RPC/Event 通信桥、IDE 上下文与 Diagnostics 监听、SecretStorage 凭证管理、项目级会话与标准化 `AgentMessage[]` 持久化、`SnapshotManager` 虚拟文档 Diff Provider、`PolicyEngine` 编程式安全引擎。
3. **Pi Agent 引擎 + Direct-TLS 直连层**：
   - `@mariozechner/pi-agent-core` 进程内运行 Agent Loop，通过 `beforeToolCall` / `afterToolCall` / `transformContext` 实现审批拦截、文件快照记录与上下文自动压缩。
   - `src/extension/agent/tools.ts` 提供进程内编码工具链（`Read` / `Write` / `Edit` / `Glob` / `Grep` / `Bash`）。
   - `@mariozechner/pi-ai` 原生直连 `anthropic-messages`、`openai-completions`、`openai-responses`、`google-generative-ai`。模型请求无需本地代理。仅 OAuth 登录期间临时监听回环地址以接收浏览器回调。
   - ChatGPT 订阅模式通过 Sign in with ChatGPT 动态注册客户端，校验 OIDC 签名、身份及订阅授权。每个配置的令牌和注册信息独立保存在 SecretStorage，跨窗口串行刷新。模型来自公开的 `/v1/models`，推理使用 `/v1/responses`，本地工具按命名空间分组，流收到 `response.completed` 后才视为成功。
   - `httpClient.ts` 中的 `directFetch`（`DirectTlsAgent` + `AsyncLocalStorage` 作用域隔离）让 Pi Agent 请求绕开 VS Code Extension Host 被劫持的 `globalThis.fetch`（不影响同一进程内的其他插件），并自动处理第三方网关 `x-api-key` ↔ `Bearer` 鉴权回退。

## 2. 目录结构

```text
VeloCode/
├── package.json                 # VS Code 插件清单与脚本
├── tsconfig.json                # Extension Host TypeScript 配置
├── esbuild.config.mjs           # Extension Host 打包配置（external: vscode, pi-agent-core, pi-ai）
├── docs/ARCHITECTURE.md         # 本架构文档
├── media/icon.svg               # Activity Bar 图标
├── src/
│   ├── shared/                  # Extension 与 Webview 共享协议、类型、默认安全策略
│   ├── extension/
│   │   ├── extension.ts         # 插件激活入口
│   │   ├── webview/             # WebviewViewProvider & CSP
│   │   ├── agent/               # AgentRunner (Pi), tools.ts, PolicyEngine, SnapshotManager
│   │   ├── auth/                # ProfileManager 与 OAuth（SecretStorage、PKCE、刷新与模型列表）
│   │   ├── session/             # Workspace 级 SessionManager (Resume & Fork)
│   │   ├── ide/                 # IdeContextService
│   │   └── utils/               # httpClient.ts (DirectTlsAgent + directFetch), urlNormalize.ts & Logger
│   └── test/                    # Vitest 单元测试
└── webview/                     # Vue 3 + Vite + TypeScript + Tailwind CSS
```

## 3. 分阶段路线图

- **Phase 1 & 2（已完成）**：插件骨架 + Pi Agent SDK 进程内引擎 + 4 种原生协议直连（Anthropic / OpenAI Chat / OpenAI Responses / Google Gemini）+ 自动拉取模型列表与会话内跨模型切换 + `beforeToolCall` 免弹窗编程式审批 + `Read/Write/Edit/Glob/Grep/Bash` 工具链 + `SnapshotManager` + `vscode.diff` 单文件/整轮回滚 + 项目级会话 Resume/Fork + Direct-TLS 透传层 + IDE 上下文注入 + Vue 3 侧边栏 UI。
- **Phase 3（账号与增强层，已实现）**：Gemini / ChatGPT OAuth 2.0 PKCE 登录与并发安全 Token 自动刷新 + Mermaid 图表渲染 + VSIX 发布打包。
