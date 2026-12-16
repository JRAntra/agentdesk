# AgentDesk

**A self-hosted desk for AI engineering teams.** Manage multiple projects, choose each role's model and effort, manage multiple CLI profiles per platform, and move authorized requests through isolated changes, tests, review and GitHub delivery.

[交互演示 / Demo](https://jrantra.github.io/agentdesk/) · [下载 / Releases](https://github.com/JRAntra/agentdesk/releases/latest) · [安全边界](SECURITY.md) · [MIT](LICENSE)

公共演示使用固定示例，不连接模型或私人仓库。真实管理端可安装在自己的 Mac 或 Linux 主机上，通过浏览器访问。单人管理，不提供共享账号或公共多租户服务。

## 3.0 · 执行治理

[工作流与预算](GOVERNANCE.md) · [Bridge v2](PROTOCOL.md) · [接口类型](governance.d.ts)

新项目默认使用十角色模板。旧项目可运行 `npm run bridge -- migrate /path/to/project`。原账号和权限留在本机。L3 及以上会在隔离容器运行指定脚本及已声明的 build、typecheck、type-check、test:acceptance 和 test:regression。

## 2.2 · 平台账号

| 平台 | 终端登录命令 | 用途 |
|---|---|---|
| Claude Code | `claude auth login` | 账号与派工 |
| OpenAI Codex | `codex login` | 账号与派工 |
| Gemini / Antigravity | `agy login` | 账号与派工 |
| GitHub Copilot、Cursor | `copilot login`、`cursor-agent login` | 账号管理 |
| OpenCode 及其 DeepSeek、xAI、Mistral、Moonshot 集成 | `opencode auth login` 或指定集成 ID | 账号管理，需支持此命令的 OpenCode 版本 |

打开「账号与自动化」查看本机默认 CLI 登录和所有已添加的账号。按平台添加账号，可以填写别名。每个额外账号都有独立配置目录。旧版 Claude 第二账号继续使用原目录。账号名称、运行配置和 CLI 授权留在本机。不要把凭据填入别名。账号状态来自各 CLI，无法查询时需在该客户端确认。OpenCode 的已配置凭据不保证可用。系统钥匙串可能共享授权，登录后请确认身份。此页不枚举浏览器会话、任意自定义目录或其他系统用户。

## 2.1 · 项目交接

[项目与工单协议 v2](PROTOCOL.md) · [独立 MCP 接入](PROTOCOL.md#agent-接入)

「添加项目」选择代码仓库根目录。已有 .agentdesk/ 时读取项目身份、说明、进度、成员职责和共享工单。首次接入自动创建统一结构，已有 2.0 项目在「项目资料」里点击「连接项目资料」。开发者只需提交 .agentdesk/ 以及引用的项目文档，其他人克隆后即可重建看板。普通 Git 拉取不会触发自动派工。自动化权限、模型登录与运行数据仅留本机。任何仓库的共享资料都要按仓库可见性审查。

## PM 对话 · 随时提需求

左侧「PM 对话」是你和项目 PM 的聊天窗口，PM 使用 Tech Leader 的模型。可以询问进度、实现现状或讨论方案。PM 会结合近期对话、工单的真实状态和代码库回答，不会自行派工或修改代码。代码库概况（分支、最近提交、已跟踪文件列表、未提交改动）总会提供；勾选「允许查阅代码」后，PM 还会按需读取相关文件并搜索关键词，含密钥等敏感信息的文件会被跳过，回复末尾会列出查阅过的文件。描述了需要实现的改动时，回复下方会附上建议需求，点击即可填入表单。

「提需求」也在对话页里。点顶部「提需求」或输入框上方的切换，写下需求后提交给 Tech Leader。勾选「全自动执行」即按「账号与自动化」中的权限拆分、派工、测试和交付，每次提交都需单独勾选。需求会以卡片形式留在对话中并实时显示阶段，待验收或负责人提问时点卡片处理。

输入框左下角的麦克风支持中文语音转文字。转写由浏览器自带的语音识别服务完成（Chrome、Edge 会把音频发送到其云端服务），文字先填入输入框，确认后再发送。需要 Chrome、Edge 或 Safari，通过 127.0.0.1 或 localhost 访问并允许麦克风权限。不支持时麦克风按钮会置灰。macOS 桌面版能否使用取决于系统 WebKit。

对话只保存在本机数据库，不写入 .agentdesk/，可随时清空。每条消息都会调用负责人配置的模型并消耗额度。请勿在对话中输入密钥或个人信息，含疑似凭据的消息会被拒绝。

## 1. 下载并启动

安装 Git、Node.js 22.23+ 和 npm。建议使用最新的 Node 22 补丁版本。从 Release 下载源码并解压，或者在终端执行以下命令。

```sh
git clone https://github.com/JRAntra/agentdesk.git
cd agentdesk
npm ci
npm run build
npm start
```

打开终端输出的完整管理地址。默认端口为 4317。访问令牌只在浏览器内存中使用，刷新后请重新打开完整链接。不要发送截图或把令牌写入仓库。修改代码后重新构建。运行 `npm test` 验证核心模块，安装 Google Chrome 后运行 `npm run smoke` 验证界面。

- **服务器部署**。在受信任的 Linux 或 Mac 主机上执行相同步骤，并在该主机安装模型 CLI、GitHub CLI 和 Docker。把项目克隆至该主机。通过 SSH 登录时使用 `ssh -L 4317:127.0.0.1:4317 user@your-server`，在这个会话中运行 npm start，用自己电脑的浏览器打开终端给出的地址。长期运行可用服务管理器设置 PORT 和 AGENT_DESK_TOKEN，使用密码管理器生成至少 32 字节随机值，例如 `openssl rand -hex 32`。打开 `http://127.0.0.1:4317/#token=YOUR_RANDOM_VALUE`。仅通过 SSH 转发访问，不开放公网端口。
- **macOS 桌面版**。安装 Xcode Command Line Tools，使用官方独立 Node 二进制，运行 `npm run mac`，打开 `dist/AgentDesk.app`。本地自签构建，未做 Apple 公证。
- **数据**。默认位于运行用户的 `~/Library/Application Support/AgentDesk`，可用 AGENT_DESK_HOME 指定独立目录。不同用户必须分开安装。备份前先停止接单并等待现有进程退出。请保护 SQLite、模型配置及 runs 下的项目副本。

## 2. 连接账号和模型

1. 在运行 AgentDesk 的机器上安装并登录需要的客户端。分别使用 [Claude Code](https://code.claude.com/docs/en/authentication)、[Codex CLI](https://developers.openai.com/codex/cli/) 或带有 agy 命令的 [Google Antigravity](https://antigravity.google/)。仅需安装实际使用的提供商。
2. 进入应用，点「添加项目」，选择 Git 仓库根目录。网页端填写服务主机上的绝对路径。选择标准团队。设置页只在选择项目后可见。
3. 在「账号与自动化」选择平台和账号。Mac 点击「在终端登录」，核对显示的命令后按回车。按 CLI 提示使用浏览器、设备码或 API 密钥授权。网页端复制登录命令，在服务主机的应用源码目录执行，使用与服务相同的系统用户和 AGENT_DESK_HOME。完成后刷新状态。
4. 在「Agent 团队」点击成员，选择提供商、账号、模型、Effort，保存并同步。派工不会自动切换账号。登录状态不代表模型额度或权限。模板型号仅作候选，实际支持取决于本机客户端和订阅。需要适配其他型号时编辑 catalog.mjs 并重建。不会自动替换模型或绕过限额。
5. TL 兼需求分析，架构师按需提供约束。执行层包含全栈、交互与体验复核、独立审查与测试、课程和重构。日常「提需求」在「PM 对话」页提交，默认只做文本分工。重大选择在详情答复。「新建任务」仅做手动记录。

## 3. 设置项目权限

在「账号与自动化」选择最高权限并保存。每次提交时明确勾选仓库执行才生效。没有勾选的任务保留文本模式。执行流程按需使用 TL、架构、开发、独立测试与审查等角色，要求模型严格提供结构化结果。未通过审批或缺少证据就停止。

| 等级 | 可以做什么 | 必要配置 |
|---|---|---|
| L0 | 文本分析与派工 | 默认，无仓库操作 |
| L1 | TL 读取指定文件并分析 | 允许路径与上下文文件，两者都要填 |
| L2 | 在独立 Git 克隆中写入、独立审查、TL 核验 | 同上，使用本地已提交 HEAD，不含未提交改动 |
| L3 | Docker 运行测试。测试失败的输出、独审意见和 TL 验收意见都会交回开发成员继续修复，最多再修复五轮 | 填 npm 脚本名，例如 test |
| L4 | 测试、独审、TL 核验后自动提交、推送独立分支并创建 PR | GitHub 仓库 owner/name 和目标分支，使用远端分支作为基线 |
| L5 | 请求受保护的 main 自动合并，等待预发布工作流与 HTTPS 验证 | 另填工作流文件名与预发布地址 |
| L6 | 生产环境 | 不提供自动生产发布权限 |

每行一个项目相对路径，不用通配符。可写范围例如 src/widgets，上下文例如 src/widgets/Button.tsx。上下文文件是 TL 先阅读的文件；TL 定案时会从可写范围内按需补充读取实现所需的文件（最多 30 个），上下文合计上限 300000 字符，超出单次请求上限的大文件只发送相关片段，详见 [工作流与预算](GOVERNANCE.md)。执行成员用逐字精确替换修改已读取的文件，只有新文件和 20000 字符以内的小文件可以整体给出，因此大文件也能修改；可以在范围内新增文件。拒绝链接、隐藏目录、依赖配置及常见凭据文件。最多 25 项，单轮最多 80 条变更，差异不超过 150000 字符。变更不符合要求（越界、找不到原文等）、回复不是有效 JSON、测试失败或超时、独审或 TL 验收不通过时，都会把具体原因交给执行成员继续修改：测试输出保留最后 8000 字符，疑似密钥的行会被隐去。默认最多五轮修复，每个缺陷最多三轮常规修复。重复失败提前仲裁，验收或预算限制优先。未推送及失败任务保留隔离副本以便复核。

## 4. 首次运行真实测试

安装 [Docker Desktop](https://www.docker.com/products/docker-desktop/) 或 Linux Docker Engine。启动引擎，执行 `docker pull node:22-bookworm-slim`。测试在禁用网络的临时容器内运行，不能临时下载依赖。首次可使用以下无依赖示例，在单独的终端中运行。

```sh
mkdir desk-example && cd desk-example
git init -b main
echo 'module.exports = (a,b) => a-b;' > sum.js
echo "require('node:assert/strict').equal(require('./sum.js')(2,3),5)" > verify.js
echo '{"scripts":{"test":"node verify.js"}}' > package.json
git add sum.js verify.js package.json
git -c user.name=Demo -c user.email=demo@localhost commit -m "Demo"
pwd
```

添加这个目录。选择 L3，两栏各填 sum.js 和 verify.js，每行一项。测试脚本名填 test。保存后在「提需求」勾选执行，输入「只改 sum.js，让两个数相加得到正确结果，保留 CommonJS 接口，不修改测试」。这会调用真实模型并消耗额度。

有依赖的项目可以在「账号与自动化」点「辅助配置」，允许后 AgentDesk 会根据已提交的 package.json 和 package-lock.json 构建本项目专用的测试镜像（npm ci --ignore-scripts），并保存进项目设置，测试时自动使用。依赖变化后重新检查会提示重建。不支持 monorepo、需原生编译或安装脚本的项目，也可以手动处理：由维护者准备可信的 Linux 测试镜像，预置 npm、tar、sh 和对应版本的 /opt/deps/node_modules。用环境变量 AGENT_DESK_TEST_IMAGE 指定已安装的本机镜像后启动服务。例如在有可信 package-lock.json 的目标仓库中使用以下独立构建示例。它不适用于所有 monorepo、原生模块和需安装脚本的项目。

```sh
docker build -t desk-test:local -f - . <<'DOCKER'
FROM node:22-bookworm-slim
WORKDIR /opt/deps
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
DOCKER
```

回到 AgentDesk 目录执行 `AGENT_DESK_TEST_IMAGE=desk-test:local npm start`。脚本在临时可写目录运行，依赖为只读。测试限时 180 秒。项目脚本与依赖必须由你信任的人员核对。

## 5. GitHub 与预发布

1. 安装 [GitHub CLI](https://cli.github.com/)，在服务主机执行 `gh auth login`、`gh auth setup-git`、`gh auth status`。只授予目标仓库所需权限。验证本地 origin 与授权的 GitHub 仓库完全一致。L4 需要可推送分支和创建 PR。仅用于你有权发送给相应模型的仓库。
2. 在目标仓库 Settings → Actions → General 开启适用的 Actions。先在 L4 核对 PR 与测试。推送或创建 PR 可能触发已有自动化，请检查所有相关工作流。
3. L5 需要管理员在 Settings → General → Pull Requests 开启 squash 和 [Allow auto-merge](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-auto-merge-for-pull-requests-in-your-repository)。在 Settings → Branches 配置经典 main 分支保护，要求必需状态检查并对管理员生效。不要绕过人工审批。当前实现使用经典保护查询，只有 Rulesets 或权限不足会停止。
4. 目标仓库须预先具备一个 main 推送触发的预发布工作流。把云端身份和权限配置在目标仓库的 Actions 或 staging 环境中。工作流需有名为 deploy 的成功任务。填文件名如 deploy.yml 与公开 HTTPS 健康检查地址。GitHub 完成合并后，AgentDesk 验证同一合并 SHA 的工作流和 deploy 任务成功，再检查 HTTPS 成功响应。不能保证业务逻辑全部正确。远端等待上限 30 分钟。合并队列和自定义部署供应商需另行适配。
5. 自动化暂停或修改授权会停止后续本地步骤。已提交到 GitHub 的自动合并、PR 和工作流需要在 GitHub 的 Pull requests 或 Actions 页面单独取消。不要将 L4 或 L5 用于可由普通提交触发生产发布的仓库。事故时由管理员使用已审核的回滚流程。AgentDesk 不会自动回滚线上环境。

[MIT](LICENSE) 允许修改、再发行及商业复用，保留版权和许可声明。模型订阅、CLI、云服务和第三方依赖受各自条款约束。
