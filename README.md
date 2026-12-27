# VeloCode

**在 VS Code 里读懂代码、规划修改、运行测试，逐块审阅 AI 写下的改动。**

VeloCode 是一款支持多模型的 AI 编程助手。你可以让一个模型分析问题，再在同一段对话里切换模型实施修复。任务运行时，侧边栏会显示工具调用、任务清单和文件改动，你可以随时补充要求或停止任务。

## 快速上手

1. 在 VS Code 1.93 或更高版本中打开项目，点击活动栏的 **VeloCode** 图标，或从命令面板运行 `VeloCode: Open Chat`。
2. 打开右上角设置，填写 API Key 或使用 ChatGPT、Google 账号登录，然后在输入框旁选择模型。需要中文界面时，将 `velocode.locale` 设为 `zh-CN`。
3. 在输入框中用 `@` 引用文件，或选中一段代码并运行 `VeloCode: Add Selection to Chat`（macOS：`Cmd+Shift+L`）。
4. 切换到 **Plan** 模式，试着发送：

   > 找出这个函数在输入为空时失败的原因。列出调用它的地方和需要补充的测试，先不要改代码。

   确认方案后切回默认模式，发送：

   > 按方案修复，补一条回归测试并运行相关测试。不要修改无关文件。

默认模式下，普通文件修改需要确认。**审批发生在写入前，Diff 审阅发生在写入后。** 你可以在聊天中逐块接受或拒绝修改，也可以打开 VS Code 的并排对比视图。文件被其他工具改写后，VeloCode 会阻止应用过期的审阅结果。

## 处理更复杂的任务

- **边执行边调整**：用实时引导给当前任务补充约束，或将后续请求排队。测试和开发服务器可以转到后台，随时查看日志、打开端口或停止进程。
- **并行调查与修改**：让多个只读子任务分别检查不同模块。需要并行改代码时，可在 Git 仓库中使用独立的 worktree，完成后选择合并或丢弃。
- **跨会话接续工作**：搜索以前的讨论，从某条消息分叉尝试另一种方案，或让 VeloCode 记住项目约定。长对话可用 `/compact` 压缩上下文。
- **扩展可用工具**：读取图片和 PDF、检索网页，或连接 MCP 服务，按工具设置启用状态和审批规则。内置网页检索与抓取可通过 `velocode.enableWebTools` 关闭。

## 模型与连接

使用 API Key 时，可选择 Anthropic Messages、OpenAI Chat Completions、OpenAI Responses 或 Google Gemini。支持自定义服务地址、拉取模型列表和手填模型 ID。也可以通过下方的 OAuth 方式登录。

API Key 和 OAuth 凭证保存在 VS Code `SecretStorage`。ChatGPT 订阅模式使用 VS Code 扩展宿主的网络设置，其他渠道的模型请求使用 Direct-TLS 直连。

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

## 项目记忆

新建会话时，VeloCode 会加载本机当前项目的记忆。在设置的「记忆」页点击 `MEMORY.md` 可直接编辑，或在聊天中说「记住：测试用 pnpm test」。只有明确选择「所有项目」的偏好才会保存到本机的 `preferences.md`。

- 每个项目在 VS Code 扩展的本地存储中有独立的 `memory/projects/<项目名>-<路径摘要>/MEMORY.md`，不随 Git 提交。使用远程开发时，文件保存在运行扩展的机器上。
- 同一 Git 仓库的子目录和关联 worktree 共用记忆。不同克隆、不同机器各自独立。非 Git 项目按文件夹区分，多根工作区以第一个文件夹为准。
- 团队规则仍从 `AGENTS.md`、`CLAUDE.md` 和 `.velo/rules/*.md` 加载。仓库根目录的旧 `MEMORY.md` 保留原样，升级后不会自动加载。需要保留的条目可以复制到「记忆」页打开的本机文件中。

## 本地开发与调试

VeloCode 基于 Pi Agent SDK 构建，扩展宿主使用 TypeScript 和 esbuild，侧边栏使用 Vue 3 和 Vite。

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

用 VS Code 打开仓库根目录，按 `F5` 启动 **Run VeloCode Extension**。在新窗口中点击活动栏的 **VeloCode** 图标，按上面的快速上手步骤配置模型。
