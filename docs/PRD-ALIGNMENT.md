# PRD v1.1 实现对照

对照 [PRD](PRD.md) 和 v0.4.1 工作区。PRD 总览的红黄绿状态描述 v0.2.0，不是当前验收结果。下表记录代码入口和本次核对范围，不代表真实服务与界面已全量验收。

| 需求 | 实现入口 | 核对结果与边界 |
| --- | --- | --- |
| 01 预算、熔断、压缩 | AgentRunner / LoopBreaker / ContextCompactor | 已有无限制与自定义预算、分级压缩、手动压缩及溢出重试。 |
| 02 意图与清单 | thinkingIntent / ThinkingBlock / TaskChecklist | 已有推理强度、展示偏好和计划工具；实际输出取决于模型能力。 |
| 03 排队与引导 | MessageQueue / AgentRunner | 扩展层队列逐轮消费，实时引导走 SDK steer；并非直接使用 SDK followUp。 |
| 04 后台命令 | BackgroundProcessManager / BackgroundProcessBar | 已有进程树管理、转后台、日志与端口检测。 |
| 05 多 Agent | SubAgentManager / SubAgentsPanel | 补独立暂停、继续和等待中取消。暂停在下次模型请求或工具执行前生效，不中断在途操作。 |
| 06 Diff | DiffView / DiffReviewCard / SnapshotManager | 补相邻 Hunk 间双向展开、窗口化渲染及按需高亮。 |
| 07 路径 | pathLinks / WorkspaceLinkService | 补 Unicode 及引号内带空格路径，仍由宿主验证存在性。 |
| 08 代码引用 | CodeRefChip | 每次重新展开复核快照位置。 |
| 09 文件读取 | tools / AgentRunner / ReadToolLabel | 长文本格式化时分批更新读取行号，不重复传输正文。 |
| 10 图片 | ImageReadLabel / ide:readImage | 优先复用会话中的图片结果；新记录回退磁盘时比对指纹。无历史原图且文件改变时不展示替代图。 |
| 11 导航 | App / promptNav / HistoryTurn | 观察用户节点交叉变化，二分定位；超过 50 轮的离屏回复按需卸载。旧 Chromium 缺少可见性事件时保留 CSS 优化。 |
| 12 可视化 | visualization / McpManager / ToolCallCard | 补 MCP 结构化结果、SQL 列行数据和文本表格入口；超限或不符合条件时保留预览。内置 Mermaid 渲染器支持部分语法。 |
| 13 记忆 | MemoryManager / MemoryPanel | 已有项目规则、个人偏好、会话排除与历史检索。 |
| 14 历史 | SessionManager / SessionSearchIndex | 分叉忽略实时引导的额外 user 角色；目标已被压缩时仅用该位置之前的可见文本重建，无法恢复已丢弃的工具记录。 |
| 15 MCP | McpManager / McpConfigStore / McpPanel | 已有三类传输、配置管理、工具开关、审批与已保存环境变量及请求头脱敏。 |
| 16 权限 | PolicyEngine / CommandSandbox / SettingsDrawer | 已有模式、规则与沙箱；补 Hook 命令默认遮挡和显式显示。该遮挡仅用于界面，不改变配置存储方式。 |
| 17 工具链 | tools / webTools / pdfReader | 已有 WebSearch、WebFetch、PDF 文本与大纲、MultiEdit。 |

## 验收建议

- 自动检查：`pnpm run typecheck`、`pnpm test`、`pnpm run build`、`git diff --check`。SessionHistory 测试覆盖万级消息索引查询，不等于冷启动到界面出结果的端到端耗时。
- 在 VS Code F5 环境中使用超过 50 轮的历史，检查导航、离屏返回和大 Diff 的单栏/双栏、全屏、上下文展开及划词；使用性能面板测量帧率，不能从单测推断 60fps。
- 使用真实模型与 MCP 服务验证推理流、引导、图表、图片变更后回看及子 Agent 暂停/继续。分别在 macOS 和 Linux 验证实验性沙箱与退出清理。
