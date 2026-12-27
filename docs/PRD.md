# VeloCode 产品需求文档

> 基线：[package.json](../package.json) `0.7.2`，VS Code `^1.93.0`。本文描述当前代码支持的用户行为、限制与验收条件，不代表真实服务、跨平台或性能验收已通过。

## 1. 产品目标与核心流程

VeloCode 面向在 VS Code 中阅读、修改和验证代码的开发者。用户应能决定模型看到哪些上下文、允许它执行哪些操作，并在保留自己修改的前提下审阅结果。

以“先分析一个缺陷，再修复并跑测试”为例：

1. 打开聊天，选择模型，把编辑器选区加入对话。在 `plan` 模式下要求定位问题，检查引用和计划，不允许直接修改文件。
2. 确认方案后切换权限模式并要求实施。根据审批提示决定是否写入文件或运行命令。任务进行中可以补充约束，也可以把下一项工作排队。
3. 查看测试日志和本轮 Diff，保留需要的修改，拒绝其余部分。如果文件已被其他工具改写，先核对磁盘内容，不强行套用旧 Diff。
4. 下次通过历史搜索继续讨论，或从某条消息分叉验证另一种方案。需要长期复用的规则单独保存为记忆。

下文保留原有 `REQ-01` 至 `REQ-17` 编号，按使用场景排列。修改行为时同步更新对应条目、实现入口和验收用例，无需另维护版本对照表。

## 2. 首次使用与模型接入

用户可从 VS Code 命令打开聊天、新建会话、添加选区或打开设置。界面支持英文和简体中文，默认英文。模型配置可保存多份，在当前会话中选择配置和模型，无需重建会话。

| 接入方式 | 用户操作与预期结果 | 限制 |
| --- | --- | --- |
| API Key | 选择 Anthropic Messages、OpenAI Chat Completions、OpenAI Responses 或 Google Gemini，配置服务地址、密钥和模型。可拉取列表或手填模型 ID。 | 兼容网关按所选协议接入；AGY 等网关要求的渠道前缀应保留。连接测试会发起实际推理，可能计费。 |
| ChatGPT OAuth | 在浏览器中授权账号和工作区，确认已授予订阅使用权限后选择模型。可查看用量、退出或删除配置。 | 仅完成身份登录不等于已授权使用套餐。额度不足或请求失败时不自动切换到 API Key。 |
| Gemini OAuth | 默认通过本机 Google Cloud CLI 登录并选择计费项目，也可使用桌面客户端 JSON。 | 项目需启用对应 API 并有可用配额；不使用 Gemini CLI 订阅额度。 |

API Key 和 OAuth 凭证通过 VS Code SecretStorage 保存。登录依赖浏览器与扩展宿主之间的回调可达性。具体配置见 [README](../README.md)，实现见 [ProfileManager](../src/extension/auth/ProfileManager.ts)、[协议类型](../src/shared/types.ts) 和 [模型适配](../src/extension/agent/PiModel.ts)。

## 3. 授权与工具边界

### REQ-16 权限模式、规则与命令隔离

用户应能区分“允许”“需要确认”和“拒绝”。以下为未设置额外放行规则时的关键区别：

| 模式 | 可观察行为 |
| --- | --- |
| `default`（默认） | 常规只读操作可执行，普通文件修改需确认。 |
| `acceptEdits` | 自动允许工作区内的常规编辑；敏感文件和命令仍按规则判断。 |
| `plan` | 禁止写入、非只读命令和非只读 MCP 工具。制定方案后由用户切换模式。 |
| `auto` | 仅对规则要求确认的操作调用当前模型审批。明确拒绝时显示原因；无法判断、格式异常、请求失败或 30 秒超时时转人工确认。 |
| `dontAsk` | 本应询问的操作直接拒绝，不弹出确认。 |
| `bypassPermissions` | 仅限当前会话显式确认；不覆盖硬性拒绝，也不自动放行高风险询问。 |

**自动审批依据与失效条件**

- 当前模型接收本轮指令、工作区根路径、工具名与参数、风险等级和询问原因。为理解“继续”等指代，另取最近最多 4 条消息中的用户和助手可见文本。历史片段不含系统消息、附件和推理内容，超过 1,200 字符时仅保留首尾各 600 字符。助手提出的方案本身不构成用户授权。
- 模型返回后重新检查策略。若新规则拒绝操作、任务已取消、用户已退出 `auto` 或本轮指令已变化，则阻止本次调用，不沿用旧审批结果。

**规则与执行环境**

- 会话放行按工具和匹配规则生效。持久化放行针对建议的命令前缀，不是对整类工具授权。命令先检查内置和自定义拒绝规则、Plan 限制，再匹配已允许前缀，最后检查询问规则。
- `Read` 读取匹配私钥规则的文件或工作区外文件时，未获会话授权则按高风险处理。只读操作不等于免审批。
- 工具调用前后可运行 Hook，来源包括设置和 `.velo/hooks.json`。`beforeToolCall` 非零退出会阻止工具执行；`afterToolCall` 将检查结果或警告反馈给模型，不自动回滚修改。界面对命令的遮挡不改变配置文件的存储方式。
- 命令沙箱为实验功能，默认关闭；启用后默认允许联网。macOS 依赖 `sandbox-exec`，Linux 依赖 `bwrap`。工具审批不等同于操作系统隔离。

实现：[PolicyEngine](../src/extension/agent/PolicyEngine.ts) · [AutoApproval](../src/extension/agent/AutoApproval.ts) · [AgentRunner](../src/extension/agent/AgentRunner.ts) · [ToolHookRunner](../src/extension/agent/ToolHookRunner.ts) · [CommandSandbox](../src/extension/agent/CommandSandbox.ts)

### REQ-15 MCP 服务

用户可在面板中增删、启停和重连 stdio、SSE、Streamable HTTP 服务，按工具设置启用和自动审批。禁用工具后不应再供模型调用。只读工具可免审批；其他工具在未自动审批或会话放行时需走审批流程。`plan` 下即使开启自动审批也不能调用非只读工具。查看已保存配置时，环境变量和请求头中的敏感值应脱敏；界面脱敏不等于配置已加密。

实现：[McpManager](../src/extension/mcp/McpManager.ts) · [McpConfigStore](../src/extension/mcp/McpConfigStore.ts) · [McpPanel](../webview/src/components/McpPanel.vue)

### REQ-17 内置工具

- 用 `Glob`、`Grep`、`Read` 定位上下文，`Write`、`Edit` 和 `MultiEdit` 修改文件。多文件替换应先校验全部匹配；任一替换无法唯一定位时，不应留下部分修改。
- `Read` 可按页提取 PDF 文本和大纲，不能据此假设扫描件支持 OCR。文本读取和 Bash 输出均设有 30,000 字符截断限制；`Grep` 跳过大于 1 MiB 的文件。无匹配不代表整个仓库不存在目标内容。
- `WebSearch`、`WebFetch` 默认开启，可通过 `velocode.enableWebTools` 关闭。开启时，`plan` 可直接使用；其他模式下，未获会话放行的联网请求按当前模式处理。关闭后所有模式均禁止这两个工具，但不限制其他工具联网。

实现：[工具注册与执行](../src/extension/agent/tools.ts) · [PDF](../src/extension/utils/pdfReader.ts) · [联网工具](../src/extension/utils/webTools.ts)

## 4. 任务执行与干预

| 需求 | 用户可观察行为与验收边界 | 实现入口 |
| --- | --- | --- |
| REQ-01 预算与恢复 | 单次请求默认 `unlimited`；选择 `custom` 后，`maxTurns` 限制工具调用次数（不是对话轮数），`maxTokenBudget` 限制本轮输入与输出 Token 合计，`0` 表示该项不限。达到任一上限时暂停并说明原因。不限预算仍受模型窗口、服务额度和循环熔断约束；连续相同调用或重复错误的默认熔断阈值为 4。 | [AgentRunner](../src/extension/agent/AgentRunner.ts)、[LoopBreaker](../src/extension/agent/LoopBreaker.ts) |
| REQ-01 上下文压缩 | 按估算的窗口占用分级处理：默认达到 65% 时先尝试裁剪旧工具结果；裁剪后仍达到 80% 时，再尝试将较早内容摘要化并保留近期消息。检测到上下文溢出时尝试强制摘要，最多自动重试一次。空闲时可用 `/compact` 指定摘要重点；运行中提示先停止或等待。 | [ContextCompactor](../src/extension/agent/ContextCompactor.ts) |
| REQ-02 过程反馈 | 推理强度可选 `off / low / medium / high`，默认 `medium`，不支持的模型回退到关闭。展示可选自动折叠、始终展开或仅意图。`TodoWrite`、`UpdatePlan` 更新任务清单；实际推理和意图内容取决于模型输出。 | [thinkingIntent](../src/shared/thinkingIntent.ts)、[TaskChecklist](../webview/src/components/TaskChecklist.vue) |
| REQ-03 排队与引导 | 排队消息由扩展逐轮消费，可编辑、排序、删除、暂停、恢复或清空。等待人工审批时，非空且运行中的队列暂停；最后一项审批处理完毕后，仅解除由审批触发的暂停，不覆盖手动暂停。引导通过 `steer` 补充当前轮指令，不是另起一轮，也不撤销已执行的操作。 | [MessageQueue](../src/extension/agent/MessageQueue.ts)、[宿主消息处理](../src/extension/webview/VeloCodeViewProvider.ts) |
| REQ-04 后台命令 | 命令可直接在后台启动或从前台转入后台。用户可查看日志、打开检测到的端口、停止进程树、重启或移除记录。检测到端口不代表服务健康，需结合日志验证。 | [BackgroundProcessManager](../src/extension/agent/BackgroundProcessManager.ts)、[进程面板](../webview/src/components/BackgroundProcessPanel.vue) |
| REQ-05 并行与子任务 | 只读工具可并行，修改操作内部串行。子任务有独立上下文，默认只读；Git 仓库可使用独立 worktree，改动由用户合并或丢弃。无可用 Git 仓库时不应直接改写主目录。支持单独暂停、继续和取消；暂停在下一次模型请求或工具执行前生效，不打断在途调用。 | [SubAgentManager](../src/extension/agent/SubAgentManager.ts)、[GitWorktreeManager](../src/extension/agent/GitWorktreeManager.ts) |

**摘要模型与历史保真度（REQ-01）**：若配置了与当前模型不同的 `smallFastModelId`，优先用它生成摘要；请求失败或摘要过短时改用当前模型。模型摘要不可用时退回从原文提取要点。手动压缩成功后显示压缩前后的 Token 估算和摘要涉及的消息数。摘要不能保证保留全部工具细节，分叉限制见 REQ-14。

## 5. 阅读上下文与审阅改动

### REQ-06 Diff 与回退

**审批决定是否执行写入，Diff 审阅处理已经发生的修改。** 用户不应把“尚未接受”理解为文件尚未落盘。

1. 对已记录快照的改动，在聊天内按文件查看单栏或双栏 Diff，支持全屏、展开相邻差异块之间的上下文，也可打开 VS Code Diff。大文件按窗口渲染并按需高亮。
2. 按差异块、文件或整轮接受或拒绝。拒绝部分差异时保留其余修改；拒绝新建文件的全部差异时移除该文件。
3. 审阅前对比磁盘内容与预期哈希。内容不一致时标记 `outdated` 并拒绝套用过期结果。快照缺失时提示不可用，不能把历史会话当成永久文件备份。

实现：[SnapshotManager](../src/extension/agent/SnapshotManager.ts) · [DiffReviewCard](../webview/src/components/DiffReviewCard.vue) · [DiffView](../webview/src/components/DiffView.vue)

### 引用、预览与长对话

| 需求 | 验收条件 | 实现入口 |
| --- | --- | --- |
| REQ-07 路径跳转 | 支持 Unicode 路径、带引号的空格路径和行号定位。宿主验证目标是否存在，不把任意文本当作可打开的文件。 | [WorkspaceLinkService](../src/extension/ide/WorkspaceLinkService.ts) |
| REQ-08 代码引用 | 选区作为引用加入输入框，可展开查看；每次重新展开都复核快照位置，不能假定原行号仍然有效。 | [CodeRefChip](../webview/src/components/CodeRefChip.vue) |
| REQ-09 文本读取 | 展示文件和读取范围；长文本格式化时分批更新行号，不重复传输正文。 | [ReadToolLabel](../webview/src/components/ReadToolLabel.vue) |
| REQ-10 图片 | 支持图片输入与读取预览。回看时优先复用会话图片；带指纹的记录回退到磁盘时须核对指纹，不能用变化后的图片冒充原图。 | [ImageReadLabel](../webview/src/components/ImageReadLabel.vue)、[图片处理](../src/shared/images.ts) |
| REQ-11 长对话 | 按用户提问跳转并标识当前位置。超过 50 个提问时，非流式的离屏回复可按需卸载；返回时应恢复显示。 | [App](../webview/src/App.vue)、[HistoryTurn](../webview/src/components/HistoryTurn.vue) |
| REQ-12 可视化 | 对符合条件的 MCP 结构化结果、SQL 行列数据或文本表格提供图表入口。超限或结构不符时保留预览。内置 Mermaid 仅支持部分语法。 | [visualization](../src/shared/visualization.ts)、[mermaidSvg](../src/shared/mermaidSvg.ts) |

## 6. 记忆与历史

### REQ-13 规则与偏好

新会话加载适用的记忆。用户可在记忆面板查看来源、管理条目或仅对当前会话排除某条规则。会话排除不应删除原文。

| 范围 | 来源与生效边界 |
| --- | --- |
| 项目记忆（默认） | `Remember` 默认写入扩展宿主本地的 `memory/projects/<项目名>-<路径摘要>/MEMORY.md`，不写入仓库。相同 Git 仓库的子目录和关联 worktree 共用；独立克隆不共用。非 Git 项目按文件夹区分，多根工作区取第一个文件夹。 |
| 个人偏好 | 仅明确要求跨项目使用时写入本机 `preferences.md`，不承诺跨机器同步。 |
| 团队规则 | 从 `AGENTS.md`、`CLAUDE.md`、`.velo/rules/*.md` 加载。旧仓库根目录 `MEMORY.md` 保留原样，不自动加载。 |

实现：[MemoryManager](../src/extension/memory/MemoryManager.ts) · [项目识别](../src/extension/memory/projectPath.ts) · [MemoryPanel](../webview/src/components/MemoryPanel.vue)

### REQ-14 会话管理与检索

- 支持新建、切换、重命名、置顶、归档、单个或批量删除，以及 Markdown、JSON 导出。
- 使用本地索引检索标题、用户消息、助手回复和工具文本，返回命中片段。`RecallSessions` 可按关键词查找旧讨论；检索结果不会自动变为长期规则。
- 可复制整个会话或从指定消息分叉，保留原会话。实时引导不额外计作用户轮次。如果目标已被压缩，只能用截至该位置的可见文本重建，无法恢复已丢弃的工具记录。分叉对话不会创建 Git 分支或回滚磁盘文件。

实现：[SessionManager](../src/extension/session/SessionManager.ts) · [SessionSearchIndex](../src/extension/session/SessionSearchIndex.ts)

## 7. 发布验收

变更相关功能时运行 `pnpm run typecheck`、`pnpm test`、`pnpm run build` 和 `git diff --check`。自动化用例见 [扩展测试](../src/test) 和 [Webview 测试](../webview/test)。以下场景还需在 VS Code 扩展开发宿主（F5）中验证：

| 场景 | 操作与通过条件 |
| --- | --- |
| 模型与额度 | 分别使用 API Key 和 OAuth 完成一次流式对话，切换模型继续提问。验证取消登录、授权不足和额度耗尽时有明确反馈，不静默切换计费渠道。 |
| 权限与审阅 | 在临时工作区以 Plan 请求写入，确认文件未变；切换模式后改两处，仅拒绝一处。再从外部改写文件，确认过期审阅不会覆盖外部修改。 |
| 自动审批 | 用可控模型响应模拟超时和格式错误，确认转人工审批；在审批返回前退出 `auto` 或变更本轮指令，确认即使模型同意也不执行原调用。 |
| 队列与预算 | 分别在队列运行和手动暂停时处理最后一项审批，确认只有前者自动恢复。设置 `custom` 和 `maxTurns=2`，请求连续执行三个不同工具，确认第三次未执行且显示暂停原因。 |
| 上下文压缩 | 运行中执行 `/compact` 应提示等待；空闲且历史足够长时指定重点压缩，检查压缩统计和后续对话。模拟连续上下文溢出，确认不会反复自动重试。 |
| 长任务 | 运行中发送引导并排队两条消息，重排后检查执行次序。启动后台服务并停止，核对端口释放；暂停和恢复子任务，分别验证 worktree 合并与丢弃。 |
| 历史与记忆 | 在关联 worktree 和独立克隆中分别新建会话，检查记忆边界。搜索消息正文并分叉，确认原会话未变；替换图片后回看旧记录。 |
| 服务与平台 | 用真实 MCP 服务检查工具开关、审批、结构化结果和断线重连。在 macOS、Linux 分别验证实验沙箱及退出时进程清理。 |
| 性能 | 加载超过 50 轮的会话和大 Diff，检查跳转、离屏返回、上下文展开和文本选择。分别测量冷启动搜索耗时与滚动帧率；索引单测不能证明端到端延迟或帧率。 |
