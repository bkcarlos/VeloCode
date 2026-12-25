# VeloCode

轻量级 VS Code AI 编程插件，基于 **Pi Agent SDK**（`@mariozechner/pi-agent-core` + `@mariozechner/pi-ai`）构建，主打：
- **原生多协议 & 零转译**：原生直连 Anthropic `/v1/messages`、OpenAI `/v1/chat/completions`、OpenAI `/v1/responses` 与 Google Gemini `/v1beta`，支持多套配置一键切换、保存后自动拉取模型列表、以及**会话中途跨 Provider / 跨模型无缝切换**。
- **凭证安全与零代理 Direct-TLS 直连**：所有 API Key 统一存入 VS Code `SecretStorage`；通过 `AsyncLocalStorage` 作用域隔离的 `directFetch`（`DirectTlsAgent`）直连上游接口，**无需启动本地代理端口**，彻底规避 macOS TUN / 代理环境下 VS Code Extension Host `fetch` 卡死问题，并自动完成 `x-api-key` ↔ `Bearer` 鉴权回退。
- **进程内轻量编码工具链**：零外部二进制依赖，内置 `Read`、`Write`、`Edit`、`Glob`、`Grep`、`Bash`（支持流式输出与超时/中断控制），单轮系统提示词极简轻快，无后台隐藏消耗请求。
- **编程式零打扰免弹窗审批**：通过 Pi Agent `beforeToolCall` Hook 接管权限逻辑——工作区常规读写与命令静默放行，破坏性命令硬拦截，敏感文件与高危命令在侧边栏内联卡片确认。
- **原生 Diff 审阅、会话分支与一键回滚**：通过 `afterToolCall` + `SnapshotManager` 配合 `velocode-snapshot:` 虚拟文档与 `vscode.diff` 提供零 Git 污染的整文件对比、单文件回退与整轮回滚；支持项目级会话恢复（Resume）与分支（Fork）。
- **IDE 上下文注入**：自动感知当前文件、选区（快捷键 `Cmd+Shift+L`）、Diagnostics 报错与 `@` 文件引用。

## 本地开发与调试

```bash
# 安装依赖
pnpm install

# 类型检查
pnpm run typecheck

# 构建插件主体（esbuild）与 Vue 3 Webview（Vite）
pnpm run build

# 运行单元测试
pnpm test
```

### 在 VS Code 中运行调试（F5）
1. 用 VS Code 打开本项目目录 `/Users/bkcarlos/code/VeloCode`。
2. 按 `F5` 启动 **Run VeloCode Extension**（Extension Development Host）。
3. 在新打开的 VS Code 窗口左侧 Activity Bar 点击 **VeloCode** 图标（可将面板拖至右侧辅助侧边栏，左侧看代码/Diff、右侧看 Agent）。
4. 点击右上角设置图标，选择协议类型（Anthropic / OpenAI Chat / OpenAI Responses / Google Gemini），填写 Base URL、Model ID 和 API Key，保存后自动拉取模型列表即可开始使用。
