# VeloCode

轻量级 VS Code AI 编程插件，基于 **Pi Agent SDK**（`@mariozechner/pi-agent-core` + `@mariozechner/pi-ai`）构建，主打：
- **原生多协议 & 零转译**：原生直连 Anthropic `/v1/messages`、OpenAI `/v1/chat/completions`、OpenAI `/v1/responses` 与 Google Gemini `/v1beta`，支持多套配置一键切换、保存后自动拉取模型列表、以及**会话中途跨 Provider / 跨模型无缝切换**。
- **凭证与网络连接**：API Key 和 OAuth 凭证统一存入 VS Code `SecretStorage`。ChatGPT 订阅模式下，登录、模型列表和聊天请求都使用 VS Code 扩展宿主的网络设置。其他渠道的模型请求使用 Direct-TLS 直连。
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
4. 打开右上角设置，选择协议。使用 API Key 时可填写 Base URL、Model ID 和 API Key。使用账号登录时按下方说明操作。

### 接入 AGY 网关

1. 在设置中新建配置，选择 **OpenAI Chat Completions** 或 **Anthropic Messages**。ChatGPT 渠道也支持 **OpenAI Responses**。扩展按所选协议发送完整模型 ID，由网关判断能否调用。
2. 填写密钥所属实例的根地址。例如线上实例 `https://agy.wecan.wang` 或本机服务 `http://127.0.0.1:18080`。自建实例同样使用上述协议。在 API Key 栏输入网关密钥，扩展会将它存入 VS Code SecretStorage。
3. Model ID 可以留空。保存后扩展用同一密钥请求 `GET /v1/models`。可在对话输入框选择模型，也可以手填完整 ID。综合密钥需保留 `chatgpt/` 或 `antigravity/` 前缀。找不到模型时，请检查渠道、白名单和账号状态，再刷新列表。
4. 「测试连接」会发送一次简短的流式推理请求，消耗模型额度。遇到 429 时按 `Retry-After` 提示等待，`plan_limit_reached` 表示 ChatGPT 套餐额度已用尽。网关决定模型的可用性和计费渠道。

### 使用 OAuth 登录

在设置中新建配置，选择登录协议，点击「登录并保存」。登录后可通过模型选择器切换模型。

- **ChatGPT OAuth** 使用 [OpenAI 面向本地应用的官方授权流程](https://developers.openai.com/siwc/token-sharing-open-source)。选择「使用 ChatGPT 继续」，在系统浏览器中选择 Plus 账号及对应工作区，授权 VeloCode 使用订阅额度。无需 API Key。升级前的 Codex 登录需要重新授权。
  - 成功授权后自动启用该配置，按账号返回的顺序列出可选模型。只有身份授权时，需再次点击登录授予订阅使用权限。其他账号或工作区请新建配置。
  - 对话、连接测试、上下文摘要和子任务都会使用该配置的额度。额度受套餐和应用限额约束。可在[管理用量](https://chatgpt.com/settings/usage)中查看用量、限额和额外点数授权。请求失败或额度耗尽不会自动改用 API Key。
  - 退出时会尝试撤销远程会话，清除本地令牌，保留账号注册信息供下次登录。删除配置会同时删除本地注册信息。
  - 如果下载签名公钥或交换令牌时出现 HTTP 403，请在运行 VS Code 扩展的机器上检查 [OpenAI 公钥地址](https://auth.openai.com/.well-known/jwks.json) 是否返回包含 `keys` 的 JSON。若返回拦截页面，请检查 VPN、代理和网络过滤设置，或联系网络管理员。浏览器能登录不代表扩展主机能访问该地址。若提示账号、工作区或地区限制，请按提示确认使用资格。
  - 若登录成功但模型列表超时，请检查扩展宿主能否访问 `api.openai.com`。需要使用系统代理时，请确认 VS Code 的 `http.proxySupport` 已启用。重新加载窗口后，点击已保存配置旁的「拉取可用模型列表」即可重试。
- **Gemini OAuth** 默认通过本机 [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) 登录。点击「使用 Google 账号登录并保存」，在浏览器完成授权，回到 VS Code 选择已启用 Generative Language API 的配额和计费项目。列表不可用时可手动输入项目 ID。账号应有该项目的 `serviceusage.services.use` 权限。此模式使用 Gemini API 的项目配额，不使用 Gemini CLI 的登录状态或订阅额度。
- 登录时扩展在独立临时目录运行 [gcloud auth application-default login](https://docs.cloud.google.com/sdk/gcloud/reference/auth/application-default/login)，请求 Google Cloud 的 `cloud-platform` 权限。凭证保存在 VS Code SecretStorage，临时目录随后清理。无需手动创建或选择 JSON。
- 未安装 gcloud 时，仍可选择「改用桌面客户端 JSON 登录」，按照 [Gemini API OAuth 指南](https://ai.google.dev/gemini-api/docs/oauth) 创建桌面客户端。该模式使用 JSON 中的项目 ID。

登录期间需让浏览器能访问扩展主机的本地回调端口。可在 VS Code 进度通知中取消登录。退出登录会清除该配置在本地保存的 OAuth 凭证，保留模型选择。如需撤销授权，请在对应服务的账号设置中操作。

### 项目记忆

新建会话时，VeloCode 会加载本机当前项目的记忆。在设置的「记忆」页点击 `MEMORY.md` 可直接编辑，或在聊天中说「记住：测试用 pnpm test」。只有明确选择「所有项目」的偏好才会保存到本机的 `preferences.md`。

- 每个项目在 VS Code 扩展的本地存储中有独立的 `memory/projects/<项目名>-<路径摘要>/MEMORY.md`，不随 Git 提交。使用远程开发时，文件保存在运行扩展的机器上。
- 同一 Git 仓库的子目录和关联 worktree 共用记忆。不同克隆、不同机器各自独立。非 Git 项目按文件夹区分，多根工作区以第一个文件夹为准。
- 团队规则仍从 `AGENTS.md`、`CLAUDE.md` 和 `.velo/rules/*.md` 加载。仓库根目录的旧 `MEMORY.md` 保留原样，升级后不会自动加载。需要保留的条目可以复制到「记忆」页打开的本机文件中。
