# AgentDesk

自托管的 AI 工程团队工作台：多项目管理，为每个角色选择模型与 Effort，管理各平台 CLI 账号，把授权的需求按「定案 → 隔离修改 → 容器测试 → 独立审查 → TL 验收 → GitHub 交付」推进。单人管理，数据留在本机。[安全边界](SECURITY.md) · [MIT](LICENSE)

## 启动

需要 Git、Node.js 22.23+。

```sh
npm ci && npm run build && npm start
```

打开终端给出的完整地址（默认端口 4317，令牌只在浏览器内存中）。服务器部署时用 `ssh -L 4317:127.0.0.1:4317 host` 转发，长期运行用 `PORT` 和至少 32 字节随机的 `AGENT_DESK_TOKEN`，不开放公网端口。macOS 桌面版：安装 Xcode Command Line Tools 后运行 `bash mac/deploy.sh`，会拉取最新 main、打包、安装到 `~/Applications/AgentDesk.app`，并把旧版本移到废纸篓、清理隔离副本与临时文件（项目数据保留）；只打包不安装用 `npm run mac`，产物在 `dist/AgentDesk.app`。首次打包前先运行一次 `bash mac/identity.sh` 创建本地签名身份，否则每次重新打包后 macOS 都会再次询问文件夹权限（也可用 `AGENT_DESK_SIGN_IDENTITY` 指定已有证书）。数据默认在 `~/Library/Application Support/AgentDesk`，可用 `AGENT_DESK_HOME` 指定。`npm test` 运行测试。

## 使用

1. 安装并登录要用的 CLI：Claude Code（`claude auth login`）、Codex（`codex login`）、Antigravity（`agy login`）。在「账号与自动化」可为每个平台添加多个账号（各自独立配置目录）；网页端复制 `node src/accounts.mjs <provider> <id>` 在服务主机运行。
2. 「添加项目」选择 Git 仓库根目录或克隆远端仓库，选择标准团队。在「Agent 团队」为成员设置提供商、账号、模型和 Effort。型号候选在 `src/catalog.mjs`。
3. 在「TL 对话」提问或切到「提需求」。TL 兼任需求分析，按需派给架构、全栈、交互、测试、审查等成员并汇总；默认只生成文本。「新建任务」只做手动记录。

## 自动化等级

在「账号与自动化」保存最高等级，每次提需求还需单独勾选。「辅助配置」会检查本机环境、请 TL 推荐配置，并在你逐项允许后代为操作（含构建项目专用的依赖测试镜像）。

| 等级 | 能做什么 | 必要配置 |
|---|---|---|
| L0 | 文本分析与派工 | 无 |
| L1 | TL 读取指定文件分析 | 可访问路径、上下文文件 |
| L2 | 在隔离 Git 克隆中修改，独立审查、TL 核验 | 同上（只用已提交的 HEAD） |
| L3 | 禁网 Docker 容器运行测试；测试、审查、验收意见交回开发继续修复（默认最多五轮） | npm 脚本名，如 test |
| L4 | 通过后推送独立分支并创建 PR | GitHub 仓库 owner/name、目标分支，`gh auth login` |
| L5 | 请求受保护 main 自动合并，等待预发布工作流的 deploy 任务和 HTTPS 验证 | 工作流文件名、公开预发布地址 |
| L6 | 生产发布 | 不提供，始终人工 |

开发成员用逐字精确替换修改文件；越界、找不到原文、无效 JSON、测试失败或审查不通过都会把具体原因交回修复。重复失败进入独立仲裁。GitHub 上已发起的合并、工作流需在 GitHub 取消，AgentDesk 不会回滚线上环境。

## 执行治理与 Token 用量

每项需求开始时冻结预算（按规模：简单缺陷 20%、界面或架构 60%、API 80%、一般功能 100%、复杂功能 200%），每次调用前在 SQLite 中预留、完成后按 CLI 回报结算；达到 60% 精简历史，80% 聚焦阻塞，最后 5% 用于收尾。「执行治理」页可调整上限、查看阶段、证据、缺陷、决策和用量。

上下文按需最小化：提示词用带标签的纯文本而不是 JSON；对话只带最近 3 条消息、相关工单摘要和仓库概况，问题里点名的函数会直接附上定义片段而不再多一轮查阅；大文件只发送与需求相关的原文片段；修复轮只看改过的文件和失败信息（重复日志折叠）；审查看差异上下文而非全文；对话、汇总、验收等轻量调用在「省 Token 模式」（默认开）下使用最低推理等级。

## 项目资料（Bridge v2）与 MCP

项目根目录的 `.agentdesk/` 通过 Git 共享：`project.json`（schemaVersion 2、稳定 id、名称、说明、可选 documentRoots）、`team.json`（角色职责，不含账号和模型）、`docs/`（指南、进度、接单规则）、`tickets/<id>.json`（每张工单一份，事件按时间追加，状态 todo/running/blocked/review/failed/done），以及 `governance.yaml`（只能收紧的数字上限）和 `requirements/ bugs/ decisions/ checkpoints/` 交接摘要。自动需求只共享标题、归属、状态和阶段，原始需求、日志、补丁和模型回答留在本机。命令行：`npm run bridge -- init|validate <path>`。

外部 Agent 用 MCP 接入（stdio）：

```sh
claude mcp add agentdesk -- node /path/to/agentdesk/src/mcp.mjs --project /path/to/repo
```

工具：`agentdesk_health`（派工路由）、`agentdesk_project_context`（资料目录）、`agentdesk_read_document`（读单篇文档）、`agentdesk_inbox`（待办）、`agentdesk_report`（按任务 ID 回报）、`agentdesk_delegate`（按本机配置派出脱敏文本任务）。先在应用中登记项目；工单和文档只是数据，不构成授权。
