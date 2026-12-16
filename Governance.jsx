import React, { useState } from "react";
import {
  Gauge,
  GitBranch,
  Bug,
  Scale,
  Coins,
  SlidersHorizontal,
  ChevronRight,
  OctagonPause,
} from "lucide-react";

const phases = {
  CREATED: "排队中",
  ANALYSIS: "需求分析",
  DESIGN: "技术设计",
  LOCKED: "需求已锁定",
  DEVELOPING: "开发中",
  TESTING: "测试中",
  TRIAGE: "缺陷分类",
  FIXING: "修复中",
  REVIEW: "独立审查",
  ARBITRATION: "独立仲裁",
  VALIDATING: "最终核验",
  DELIVERING: "交付中",
  AWAITING_ACCEPTANCE: "待验收",
  COMPLETED: "已完成",
  BLOCKED: "已暂停",
  BUDGET_EXHAUSTED: "预算耗尽",
  NEEDS_HUMAN_REVIEW: "待人工决定",
  CANCELLED: "已取消",
};
const label = (phase) => phases[phase] || phase || "未记录";
const needs = (f) =>
  ["BLOCKED", "BUDGET_EXHAUSTED", "NEEDS_HUMAN_REVIEW"].includes(f.phase);
const active = (f) =>
  !f.shared &&
  Object.hasOwn(phases, f.phase) &&
  !needs(f) &&
  !["COMPLETED", "CANCELLED", "AWAITING_ACCEPTANCE"].includes(f.phase);
const fmt = (n) => Number(n || 0).toLocaleString("zh-CN");
const title = (f) => f.title || f.id;
const stamp = (value) =>
  value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";
const text = (value) =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2);
const openBugs = (f) =>
  (f.bugs || []).filter((b) => !["VERIFIED", "CLOSED"].includes(b.status));
const labelOf = (f) =>
  [f.shared ? "共享记录" : "", label(f.phase), f.delivery].filter(Boolean).join(" · ");
const phaseOwner = {
  DEVELOPING: "fullstack",
  FIXING: "fullstack",
  TESTING: "tester",
  REVIEW: "review",
  ARBITRATION: "arbitrator",
  DESIGN: "architect",
};
const sum = (rows, k) => rows.reduce((n, r) => n + (Number(r[k]) || 0), 0);
const amount = (rows) =>
  rows.length && rows.every((r) => Number.isFinite(r.cost))
    ? "$" + sum(rows, "cost").toFixed(4)
    : "未知";
const sizes = {
  feature: "一般功能",
  bug: "简单 Bug",
  ui: "UI 组件",
  api: "API 功能",
  complex: "复杂功能",
  design: "架构设计",
  refactor: "等价重构",
};

// Share of the project's 需求预算 for each size, as in governance.mjs.
const sizeShare = {
  bug: 0.2,
  ui: 0.6,
  api: 0.8,
  feature: 1,
  complex: 2,
  design: 0.6,
  refactor: 1,
};
const wan = (n) => (n >= 10000 ? +(n / 10000).toFixed(1) + " 万" : fmt(n));

export function SizePicker({ base, ...props }) {
  return (
    <select aria-label="任务规模" name="size" {...props}>
      {Object.entries(sizes).map(([id, name]) => (
        <option key={id} value={id}>
          {name}
          {base > 0 ? " · " + wan(Math.floor(base * sizeShare[id])) + " Token" : ""}
        </option>
      ))}
    </select>
  );
}

export function governanceDaily(flows) {
  return flows.map((f) =>
    [
      title(f),
      labelOf(f),
      f.shared ? null : fmt(f.calls) + " 次调用",
      fmt(f.repairs) + " 轮修复",
      openBugs(f).length + " 项未验证缺陷",
      needs(f) ? f.reason || "请查看检查点" : null,
    ]
      .filter(Boolean)
      .join(" · "),
  );
}

export function FlowTag({ flow: f, agent }) {
  if (!f) return null;
  const owner = f.role || f.agentId || phaseOwner[f.phase];
  return (
    <small className="gov-tag ellipsis">
      {labelOf(f)}
      {active(f) && owner ? " · " + agent(owner).name : ""} · 修复 {fmt(f.repairs)} 轮
    </small>
  );
}

export function GovStatus({ data, onOpen }) {
  if (!data) return null;
  const { flows = [], usage = [], config = {} } = data;
  const problems = flows.filter(needs).length;
  return (
    <button className="gov-summary panel" onClick={onOpen}>
      <Gauge />
      <b>执行治理</b>
      <span>{flows.filter(active).length} 项执行中</span>
      <span className={problems ? "gov-alert" : ""}>{problems} 项需处理</span>
      <span>
        {sum(
          flows.map((f) => ({ n: openBugs(f).length })),
          "n",
        )}{" "}
        项未验证缺陷
      </span>
      <span>
        {fmt(sum(usage, "tokens"))}
        {config.projectTokens ? " / " + fmt(config.projectTokens) : ""} Token
      </span>
      <ChevronRight />
    </button>
  );
}

function Timeline({ flow: f }) {
  return (
    <div className="gov-trace">
      {(f.history || []).map((h, i) => (
        <div key={i}>
          <b>{label(h.phase)}</b> <small>{stamp(h.at)}</small>
          {h.reason && <p>{h.reason}</p>}
        </div>
      ))}
    </div>
  );
}
function Proof({ name, value }) {
  if (value == null || value === "" || (Array.isArray(value) && !value.length)) return null;
  return (
    <details className="gov-proof">
      <summary>{name}</summary>
      <pre>{text(value)}</pre>
    </details>
  );
}
export function FlowDetail({ flow: f }) {
  if (!f) return null;
  return (
    <div className="gov-detail">
      <b className={needs(f) ? "gov-alert" : ""}>{labelOf(f)}</b>
      <p>
        {[
          !f.shared && fmt(f.calls) + " 次调用",
          !f.shared && fmt(f.tokens) + " Token",
          fmt(f.repairs) + " 轮修复",
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {f.config?.featureTokens > 0 && (
        <div className="gov-meter">
          <progress max={f.config.featureTokens} value={f.tokens || 0} />
          <small>
            {sizes[f.size] || "一般功能"}预算已用{" "}
            {Math.round((100 * (f.tokens || 0)) / f.config.featureTokens)}% · 上限{" "}
            {fmt(f.config.featureTokens)} Token
            {f.config.requestTokens ? " · 单次请求 ≤ " + fmt(f.config.requestTokens) : ""} ·{" "}
            {fmt(f.config.maxCalls)} 次调用
          </small>
        </div>
      )}
      {f.reason && <p className="gov-alert">{f.reason}</p>}
      {f.codeVersion && <small>验证版本 {f.codeVersion}</small>}
      {(f.gates || []).map((g, i) => (
        <details key={i} className="gov-proof">
          <summary>
            {g.pass === true ? "通过" : g.pass === false ? "未通过" : "未验证"} · {g.name}
          </summary>
          <small>{g.codeVersion}</small>
          <pre>{text(g.evidence)}</pre>
        </details>
      ))}
      {f.syncError && <p role="alert">{f.syncError}</p>}
      <Proof name="结构化交接" value={f.packets} />
      <Proof name="恢复检查点" value={f.checkpoint} />
      <Proof name="锁定的需求与验收条件" value={f.requirements} />
      {f.history?.length > 0 && (
        <details className="gov-proof">
          <summary>执行历程 · {f.history.length}</summary>
          <Timeline flow={f} />
        </details>
      )}
    </div>
  );
}
const limits = [
  [
    "Token 预算",
    [
      ["featureTokens", "一般功能"],
      ["bugTokens", "单个缺陷"],
      ["agentTokens", "单个 Agent"],
      ["requestTokens", "单次请求"],
      ["projectTokens", "项目累计 · 0 不限"],
    ],
  ],
  [
    "执行上限",
    [
      ["maxCalls", "模型调用次数"],
      ["maxMinutes", "执行分钟数"],
      ["maxApiRetries", "接口重试次数"],
      ["maxDesigns", "架构修订轮数"],
      ["maxReviews", "代码审查轮数"],
    ],
  ],
  [
    "修复与仲裁",
    [
      ["maxRepairs", "功能修复总轮数"],
      ["maxBugFixes", "单个缺陷修复次数"],
      ["maxNoProgress", "无进展轮数"],
      ["maxDisputes", "争议轮数"],
      ["maxArbitrations", "单个缺陷仲裁次数"],
      ["maxPostFix", "仲裁后修复次数"],
    ],
  ],
  [
    "费用估算 · USD",
    [
      ["maxUSD", "每项需求费用上限 · 0 不限"],
      ["usdPerMillion", "每百万 Token 单价 · 0 未知"],
    ],
  ],
];
function Limits({ config, effective, run, busy }) {
  const [draft, setDraft] = useState({});
  const changes = Object.keys(draft);
  return (
    <form
      className="gov-settings"
      onSubmit={async (e) => {
        e.preventDefault();
        const values = { ...config };
        changes.forEach((key) => (values[key] = Number(draft[key])));
        if (await run("saveGovernance", { config: values })) setDraft({});
      }}
    >
      <p>
        本机设置用于此项目。项目文件可以收紧上限，现有任务不会自动恢复。提高预算后，请在任务详情明确重试。
      </p>
      {limits.map(([name, fields]) => (
        <section key={name}>
          <h3>{name}</h3>
          <div>
            {fields.map(([key, caption]) => (
              <label key={key}>
                {caption}
                <input
                  type="number"
                  value={draft[key] ?? config[key] ?? ""}
                  name={key}
                  min={["projectTokens", "maxUSD", "usdPerMillion"].includes(key) ? 0 : 1}
                  max={1000000000}
                  step={["maxUSD", "usdPerMillion"].includes(key) ? "any" : 1}
                  onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                  required
                />
                {effective[key] !== config[key] && (
                  <small>项目限制 {fmt(effective[key])}</small>
                )}
              </label>
            ))}
          </div>
        </section>
      ))}
      <p>
        预算达到 60% 时压缩上下文，80% 后聚焦阻塞问题，最后 5%
        用于保存现场与汇报。模型客户端可能不回传精确用量，费用仅供估算。
      </p>
      <div className="gov-actions">
        <button
          type="button"
          className="btn"
          disabled={!changes.length || busy}
          onClick={() => setDraft({})}
        >
          还原
        </button>
        <button className="btn primary" disabled={!changes.length || busy}>
          保存治理设置
        </button>
      </div>
    </form>
  );
}

function Meter({ usage, flows, agent, profiles }) {
  const [field, setField] = useState("feature");
  const grouped = new Map();
  for (const row of usage) {
    const key =
      field === "account"
        ? row.provider +
          " · " +
          (profiles.find((p) => p.provider === row.provider && p.id === row.account)
            ?.label ||
            row.account ||
            "默认账号")
        : row[field];
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }
  function name(key) {
    return (
      (field === "feature"
        ? flows.find((f) => f.id === key)?.title
        : field === "role"
          ? agent(key).name
          : null) ||
      key ||
      "未记录"
    );
  }
  const sorted = [...grouped].sort((a, b) => sum(b[1], "tokens") - sum(a[1], "tokens"));
  return (
    <>
      <div className="flex">
        <h2>累计用量</h2>
        <select
          aria-label="用量分组"
          value={field}
          onChange={(e) => setField(e.target.value)}
        >
          {Object.entries({
            feature: "按需求",
            role: "按成员",
            account: "按账号",
            provider: "按平台",
            model: "按模型",
          }).map(([key, title]) => (
            <option value={key} key={key}>
              {title}
            </option>
          ))}
        </select>
      </div>
      <p>
        本机项目记录共 {fmt(sum(usage, "calls"))} 次调用，估算费用 {amount(usage)}
        。含估算的用量标有 ≈，未知费用不计作零。订阅余额以平台显示为准。
      </p>
      {!sorted.length ? (
        <Blank>尚无模型调用记录</Blank>
      ) : (
        <div className="gov-usage">
          <div>
            <b>分组</b>
            <b>调用</b>
            <b>Token</b>
            <b>估算费用</b>
          </div>
          {sorted.map(([key, rows]) => (
            <div key={key}>
              <span>
                {name(key)}
                <progress
                  max={Math.max(1, sum(usage, "tokens"))}
                  value={sum(rows, "tokens")}
                />
              </span>
              <span>{fmt(sum(rows, "calls"))}</span>
              <span>
                {rows.some((r) => r.estimated) ? "≈ " : ""}
                {fmt(sum(rows, "tokens"))}
              </span>
              <span>{amount(rows)}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
function Blank({ children }) {
  return (
    <div className="gov-blank">
      <Gauge />
      {children}
    </div>
  );
}
function Controls({ f, show, tasks, run, busy }) {
  const [confirm, setConfirm] = useState(false);
  const task = tasks.find((t) => t.id === f.id);
  if (!task) return null;
  return (
    <div className="gov-actions">
      {active(f) &&
        ["running", "queued"].includes(task.status) &&
        (confirm ? (
          <>
            <button className="btn" disabled={busy} onClick={() => setConfirm(false)}>
              继续执行
            </button>
            <button
              className="btn gov-alert"
              disabled={busy}
              onClick={() => run("cancelFeature", { taskId: f.id })}
            >
              确认停止后续执行
            </button>
          </>
        ) : (
          <button className="btn" onClick={() => setConfirm(true)}>
            <OctagonPause />
            停止任务
          </button>
        ))}
      <button className="link" onClick={() => show(task)}>
        查看需求
        <ChevronRight />
      </button>
    </div>
  );
}
const tabs = [
  ["执行记录", GitBranch],
  ["缺陷登记", Bug],
  ["决策中心", Scale],
  ["成本与用量", Coins],
  ["治理设置", SlidersHorizontal],
];
export function Governance({ data, agent, profiles, ...actions }) {
  const [tab, setTab] = useState(0);
  if (!data) return <Blank>本项目未载入治理记录，请检查本地服务版本。</Blank>;
  const { flows = [], usage = [], config = {} } = data;
  const sorted = [...flows].sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  const count = (key) =>
    sum(
      flows.map((f) => ({ n: f[key]?.length })),
      "n",
    );
  return (
    <div className="governance">
      {data.warning && <p role="alert">{data.warning}</p>}
      <div className="panel gov-stats">
        {[
          ["执行中", flows.filter(active).length, "共 " + flows.length + " 条执行记录"],
          [
            "待处理",
            flows.filter(needs).length,
            flows.filter((f) => f.phase === "AWAITING_ACCEPTANCE").length + " 项待验收",
          ],
          [
            "未验证缺陷",
            flows.reduce((n, f) => n + openBugs(f).length, 0),
            count("decisions") + " 项裁决",
          ],
          [
            "累计 Token",
            fmt(sum(usage, "tokens")),
            config.projectTokens ? "上限 " + fmt(config.projectTokens) : "未设项目上限",
          ],
        ].map(([title, value, note]) => (
          <div key={title}>
            <small>{title}</small>
            <b>{value}</b>
            <small>{note}</small>
          </div>
        ))}
      </div>
      <nav aria-label="治理页面">
        {tabs.map(([title, Icon], i) => (
          <button key={title} onClick={() => setTab(i)} aria-pressed={tab === i}>
            <Icon />
            {title}
          </button>
        ))}
      </nav>
      <section className="panel padded">
        {tab === 0 &&
          (!sorted.length ? (
            <Blank>提交需求后，在此查看执行历程、验收证据与检查点。</Blank>
          ) : (
            sorted.map((f) => (
              <details className="gov-line" key={f.id}>
                <summary>
                  <span>
                    {title(f)}
                    <small>
                      {stamp(f.updatedAt)}　·　
                      {!f.shared && <>{fmt(f.calls)} 次调用　·　</>}修复 {fmt(f.repairs)} 轮
                    </small>
                  </span>
                  <b className={needs(f) ? "gov-alert" : ""}>{labelOf(f)}</b>
                </summary>
                <FlowDetail flow={f} />
                <Controls f={f} {...actions} />
              </details>
            ))
          ))}
        {tab === 1 && (
          <>
            <h2>缺陷 · {count("bugs")}</h2>
            {!count("bugs") && <Blank>当前没有缺陷记录。</Blank>}
            {sorted.flatMap((f) =>
              (f.bugs || []).map((b) => (
                <details key={f.id + b.id} className="gov-line">
                  <summary>
                    <span>
                      {b.title || b.id}
                      <small>
                        {title(f)} · 修复 {fmt(b.retryCount)} 次 · 仲裁{" "}
                        {fmt(b.arbitrationCount)} 次
                      </small>
                    </span>
                    <b>
                      {b.status === "VERIFIED"
                        ? "已验证"
                        : b.status === "OPEN"
                          ? "待验证"
                          : b.status}
                    </b>
                  </summary>
                  <p>
                    编号 {b.id} · 版本 {b.codeVersion} · 连续无进展 {fmt(b.noProgressCount)}{" "}
                    轮 · 争议 {fmt(b.disputeCount)} 轮
                  </p>
                  <Proof name="复现证据" value={b.evidence} />
                  <Proof name="历史修复" value={b.attemptedSolutions} />
                  <Controls f={f} {...actions} />
                </details>
              )),
            )}
            <h2>改进建议 · {count("backlog")}</h2>
            {!count("backlog") && <p>非阻塞意见将在此单独列出。</p>}
            {sorted.flatMap((f) =>
              (f.backlog || []).map((b, i) => (
                <p key={f.id + i}>
                  {title(f)} · {b.title || text(b)}
                </p>
              )),
            )}
          </>
        )}
        {tab === 2 && (
          <>
            {!count("decisions") && !count("requirements") && !flows.some(needs) && (
              <Blank>需求定案、仲裁与待决定事项将在这里显示。</Blank>
            )}
            {sorted
              .filter((f) => needs(f) || f.decisions?.length || f.requirements?.length)
              .map((f) => (
                <section className="gov-decision" key={f.id}>
                  <h3>{title(f)}</h3>
                  {needs(f) && (
                    <p className="gov-alert">
                      {label(f.phase)} · {f.reason || "请核对任务记录"}
                    </p>
                  )}
                  {(f.requirements || []).map((r, i) => (
                    <details key={i} className="gov-proof">
                      <summary>
                        需求 v{r.version || i + 1} ·{" "}
                        {f.shared
                          ? fmt(r.acceptanceCount) + " 项验收标准"
                          : "L" + (r.level ?? "—")}
                      </summary>
                      <p>{r.brief}</p>
                      <pre>
                        {Array.isArray(r.acceptance)
                          ? r.acceptance.join("\n")
                          : text(r.acceptance)}
                      </pre>
                      <small>
                        {r.base}　{r.test}
                      </small>
                    </details>
                  ))}
                  {(f.decisions || []).map((d, i) => (
                    <details key={i} className="gov-proof">
                      <summary>
                        {d.bugId} · {d.decision}
                      </summary>
                      <p>{d.reason}</p>
                      <small>{d.codeVersion}</small>
                    </details>
                  ))}
                  <Controls f={f} {...actions} />
                </section>
              ))}
          </>
        )}
        {tab === 3 && (
          <Meter usage={usage} flows={flows} agent={agent} profiles={profiles} />
        )}
        {tab === 4 && (
          <Limits
            config={data.localConfig || config}
            effective={config}
            run={actions.run}
            busy={actions.busy}
          />
        )}
      </section>
    </div>
  );
}
