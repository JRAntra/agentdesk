# AgentDesk 3.0 · 执行治理

客户只与 TL 沟通。TL 确认目标、边界、验收标准，重大范围选择暂停询问。调度器验证下一步，模型只提交结果。项目操作仍受本机授权和每张需求的确认限制。共享资料、外部 MCP 回报和聊天均不能直接验收自动工单。

```mermaid
flowchart TD
 Client[客户] <--> TL[技术负责人兼需求分析]
 TL <--> O[AgentDesk Orchestrator]
 O <--> A[架构师]
 O <--> Dev[全栈 / UX / 重构 / 内容]
 O <--> QA[独立测试与独立代码审查]
 O <--> Helper[仲裁与摘要]
 O --> Ledger[SQLite 预算与检查点]
 O --> Tools[Git / Docker / GitHub]
```

## 执行状态

```mermaid
stateDiagram-v2
 [*] --> ANALYSIS
 ANALYSIS --> DESIGN
 DESIGN --> LOCKED
 LOCKED --> DEVELOPING
 DEVELOPING --> TESTING
 TESTING --> REVIEW
 REVIEW --> VALIDATING
 VALIDATING --> DELIVERING
 DELIVERING --> AWAITING_ACCEPTANCE
 AWAITING_ACCEPTANCE --> COMPLETED
 TESTING --> TRIAGE
 REVIEW --> TRIAGE
 VALIDATING --> TRIAGE
 TRIAGE --> ARBITRATION
 TRIAGE --> FIXING
 ARBITRATION --> FIXING
 FIXING --> TESTING
```

- L0/L1 交付分析。L2 只记录实现，未执行测试。L3 起按同一 Git 树核对测试、Tester、Reviewer 和 TL 证据。L4 创建 PR，L5 需要预发布验证。生产始终人工控制。最终验收前会重新检查保留的本地副本。
- 停止状态包括等待客户、预算耗尽、待人工复核和取消。只有原机器可显式重试未交付的任务。过期工作进程失去执行权。发生交付中断时先核对远端，不自动重推。
- 触发重复失败时按测试、组件、错误特征登记问题。两轮无进展或争议进入独立仲裁。只有明确要求修复才允许一次追加修复，其他结论等待复核。非阻塞建议进入待办。锁定后业务变更需要新需求，旧记录保留。
- 角色按任务启用。客户指定账号和模型，模型不会自行换号或提升额度。摘要只在长文本交接时启用。模型状态建议不能改变流程。

## 资源与数据

执行治理设置保存在本机。Bridge v2 的 governance.yaml 只可收紧数字上限。每张需求开始时冻结预算，重试保留累计用量。普通需求预算分别按简单缺陷 20%、界面或架构 60%、API 80%、一般功能或重构 100%、复杂功能 200% 分配。用量达到 60% 精简历史，80% 限制可选工作，最后 5% 留给收尾。每次调用前按约 1 个 Token 对应 1 个中文字符或 3.5 个英文字符估算请求大小。上下文超过单次请求上限时，超过 12000 字符的文件只发送与需求相关的原文片段（围绕 TL 给出的 focus 名称，片段之间标注省略的行号），这类文件只能精确替换，不能整体重写。开发前会先估算一轮开发与核验的用量：片段会尽量压到剩余预算能跑两轮，至少一轮；连一轮都不够时直接停止，并给出建议预算和合适的任务规模，不再消耗额度。单次请求超限只说明上下文过大，不会把需求标成预算耗尽，会转为待人工决定。项目累计和费用上限默认关闭。费用按用户给出的每百万 Token 保守估价计算，订阅剩余额度无法从 CLI 确认。

每次派工通过 SQLite BEGIN IMMEDIATE 预留输入估值和角色输出余量，完成后按 CLI 返回总量结算。供应商不回传或中断时保留预留值。调用次数、租约和执行时间由程序约束。CLI 实际用量可能超过预留，无法提供精确扣费保证。对话每轮和单次外部委派独立计量，仍占项目总额。

迁移前备份本机数据库与 .agentdesk。旧任务保持原记录，只有新执行才产生完整证据。失败副本留在本机 runs 下。共享摘要隐藏模型正文、凭据和本机路径。团队通过 Git 交接，多个独立服务不会共享执行锁。回退前停止所有任务，恢复旧程序、原数据库与原桥接目录。
