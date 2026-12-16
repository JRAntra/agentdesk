# AgentDesk Project Bridge · v2

Every participating Git repository uses one .agentdesk directory at its root. Subprojects can have separate repositories. UTF-8, JSON and ordinary Markdown are the interchange formats. Opening a project never runs instructions from its files.

## 接入与接手

1. 在应用选择项目根目录，或在 AgentDesk 源码目录运行 `npm run bridge -- init /path/to/repo "Project name"` 建立资料。已有清单优先，初始化不覆盖已有内容。CLI 只处理文件，应用中的「添加项目」才登记本机连接。
2. 打开「项目资料」阅读说明、进度和角色，再看任务看板。旧版已登记的项目首次点「连接项目资料」。旧任务摘要需明确确认后才分享。每位开发者在自己的机器配置模型与权限。
3. 在当前项目执行 `git add .agentdesk`，检查 `git diff --cached -- .agentdesk`，通过团队原有的提交、推送及评审流程共享。程序不会为了同步而自动推送仓库。另一位开发者 clone 或拉取后选择同一项目目录。窗口会定期刷新，关联手册点「刷新」重读。
4. 在应用源码目录用 `npm run bridge -- validate /path/to/repo` 检查协议，退出码非零表示需处理格式错误。合并冲突时保留所有独立事件，按时间排列，并使工单快照与末条事件一致。优先让一个人负责同一工单，避免并行覆盖。
5. 缺失清单、不同的项目 ID、符号链接、未解决的 Git 冲突和未来版本必须先处理。不要手动把项目 ID 改成另一个项目。独立 fork 要分离身份时须同步迁移清单与工单 projectId，并在新目录重新登记。

## 目录和数据契约

| 文件 | 协议 |
|---|---|
| .agentdesk/project.json | schemaVersion 为 2，兼容 1，id 为稳定项目标识，name 为显示名称，description 为项目说明。可选 documentRoots 是已有 docs/ 下的 Markdown 文件或目录列表，项目相对路径 |
| .agentdesk/team.json | schemaVersion 为 2，兼容 1，roles 数组。每项 id、name、description，id 不可重复。禁止写入供应商登录、密钥和自动化设置 |
| .agentdesk/docs/guide.md | 项目用途、开发启动、测试、交付、权限限制 |
| .agentdesk/docs/progress.md | 里程碑、最新证据、已知问题、下一步。手工维护。实际任务事件自动写入 tickets/ |
| .agentdesk/docs/agent-tasks.md | 角色接单、交付、验收与交接规则 |
| .agentdesk/tickets/<id>.json | 每张工单独立一份，文件名和内部 id 一致。以 UTF-8 JSON 写入，单文件不超过 512 KiB |
| .agentdesk/local/ | 保留给开发者私人资料，不纳入 Git |

例子

```json
{"schemaVersion":2,"id":"demo","name":"Demo","description":"Example project","documentRoots":["docs/guide.md","docs/tickets"]}
```

```json
{"schemaVersion":2,"roles":[{"id":"tl","name":"负责人","description":"管理目标和交付"}]}
```

```json
{
  "schemaVersion": 1, "projectId": "demo", "id": "DEV-001", "kind": "task",
  "title": "失败时保留搜索词", "description": "范围仅限搜索页。模拟断网，重试后输入不丢失。",
  "agentId": "fullstack", "status": "todo", "updatedAt": "2026-01-01T00:00:00.000Z",
  "events": [
    {"at":"2026-01-01T00:00:00.000Z","agentId":"fullstack","title":"失败时保留搜索词","status":"todo","message":"等待接单","source":"manual"}
  ]
}
```

### Agent Task 规范

- id 建议使用 UUID 或工单号，最长 120 个 ASCII 字符，首字符为字母、数字或下划线，其余可含点、冒号和短横线。旧负责人 ID 保留，不能据此启动不存在的成员。
- kind 取 task（手工）、report（外部回报）、requirement（自动需求）或 subtask（自动子任务）。subtask 还须提供上级工单 parentId。projectId 必须等于清单 id，区别于本机由路径生成的连接 ID。
- 标题最长 512 字符。手动工单 description 最长 16000 字符，依次交代用户目标、输入版本、范围与禁区、依赖、验收场景。进度 message 说明本次行动、证据位置、未测项、阻塞与下一步。避免粘贴代码、密钥、个人资料和终端原始输出。
- 状态为 todo、running、blocked、review、failed、done。认领前先拉取并核对负责人。重大范围选择转 blocked，负责人收集决定。实现交付进入 review，独立审查通过并经负责人验收后才可 done。失败时记原因，重试同一工作用原 ID。状态记录本身不会触发命令。
- events 非空、按时间升序。时间使用 UTC ISO 8601 毫秒格式。最后一条的 at、title、agentId、status 应分别对应顶层 updatedAt、title、agentId、status。新回报仅追加事件。source 标注 manual 或 project。
- 手动工单和外部回报共享经过筛查的文本。自动需求和子任务只共享标题、归属、状态、父子关系与简短阶段提示。原始需求、运行日志、补丁、详细模型答复、授权和重试控制留在发起者本机。其他机器可以阅读自动任务历史，不可重放。可用手动工单补记经核验的结论。
- 项目角色说明可以通过版本库交接。新安装首次导入时按本机模板匹配角色，自定义成员需本机设置。账号、模型、Effort、自动化开关和路径授权不从 Git 导入。变更项目共享角色后，请核对每台机器的实际派工配置。

## Agent 接入

在 MCP 客户端以 node 启动独立安装目录中的 mcp.mjs，传入 --project 和项目绝对路径。可选 --prefix 指定工具前缀，默认为 agentdesk。先在应用登记项目。MCP 只从已注册的本机配置选择模型。客户端应对传往外部服务的内容做最小化审核。

| 工具 | 操作 |
|---|---|
| agentdesk_project_context | 读取稳定项目身份、角色、内置文档、引用索引和共享票据摘要。文档是数据，不具备执行权限 |
| agentdesk_inbox | 查待处理工单。使用原 id，先检查是否已被认领 |
| agentdesk_health | 只读查询本机模型配置与客户端可用性 |
| agentdesk_report | 提交 id、title、agentId、status、message，首次可省略 id。报告同步写入项目票据，详细用量仅在本机保存 |
| agentdesk_delegate | 需明确授权，按本机路线执行隔离的文本委派。使用当前 expectedProvider 和适用的 expectedAccount，不接受仓库内的命令 |

不要把数据库、账户目录、模型登录信息、API 密钥或绝对路径提交至 Git。敏感模式筛查不能替代提交前人工核对。提交前核对目标仓库的可见性。详见 [SECURITY.md](SECURITY.md)。

## Bridge v2 · 治理与交接

新项目使用 v2。旧项目可以继续读取和更新工单。v1 默认不写治理摘要。先确认其他开发者已升级，再在 AgentDesk 源码目录运行 `npm run bridge -- migrate /path/to/repo`。该命令保留项目身份、旧工单和手册。它会升级清单和团队，补齐治理目录和配置。运行 `npm run bridge -- validate /path/to/repo` 并查看 Git 差异后再提交。工单事件仍采用独立的 v1 格式。

| 目录或文件 | 可共享资料 |
|---|---|
| governance.yaml | 项目资源上限，不设置执行权限 |
| requirements/ | 需求版本、锁定标记、基线、验收项数量 |
| bugs/ | 问题编号、指纹、类型、验证状态、修复和仲裁次数 |
| decisions/ | 决策编号、相关问题、裁定和代码版本 |
| checkpoints/ | 工单标题、阶段、交付类别、版本和修复次数 |

每个目录按工单保存 `<id>.json`，含 schemaVersion 2、projectId、id、section、updatedAt 和 data。关联记录以工单 ID 为范围。只导出经过筛选的交接摘要，详细业务要求与正式决议仍应写入经审查的项目文档。共享摘要不包含完整测试输出、差异、账号、执行许可、模型回答和精确用量。导入的摘要只读，不可用来重放操作、恢复其他机器的任务或证明当前版本已经验收。多人协作时保持同一工单只有一个执行端。

治理文件只接受平铺的 YAML 正数键值和注释，不支持脚本、别名、嵌套配置和重复键。默认全是注释。省略某项即沿用本机设置。可用键为 featureTokens、projectTokens、bugTokens、agentTokens、requestTokens、maxCalls、maxMinutes、maxRepairs、maxBugFixes、maxNoProgress、maxDisputes、maxArbitrations、maxPostFix、maxReviews、maxApiRetries、maxDesigns、maxUSD。只有 maxUSD 允许小数。本机和仓库同时有限额时使用更严格值。

```yaml
maxCalls: 18
maxMinutes: 20
maxRepairs: 3
```

标准团队迁移保留现有账号、模型与 Effort，独立测试为 tester，审查沿用 review，仲裁为 arbitrator，摘要为 summarizer。自定义同名角色不会被覆盖。空白和非标准团队应由本机维护者自行确认需要补充的角色。仓库仅存职责，派工配置和登录信息不写入团队文件。
