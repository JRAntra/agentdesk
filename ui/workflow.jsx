import React, { useState } from "react";
import { ChevronRight, Monitor, Globe, CheckCircle2, Circle, GitBranch } from "lucide-react";
import "./workflow.css";

const targetNames = { workspace: "仅隔离工作区", web: "Web 本机预览", mac: "macOS 验收版", both: "macOS 与 Web" };
const riskNames = { conservative: "保守", balanced: "均衡", fast: "快速迭代" };
const reason = {
  conservative: "仅允许保留不影响操作的轻微问题。",
  balanced: "中等影响的问题须可逆、有替代办法，且修复代价高于收益才可延期。",
  fast: "可延期影响有限、可逆的非核心问题。"
};
const roles = { tl: "Planner · 规划与核验", fullstack: "Developer · 开发", combined: "规划与开发合并", tester: "Tester · 独立测试",
  review: "独立审查", ux: "专项设计", refactor: "专项重构" };
export function Models({ agents, edit, profiles }) {
  const rows = Object.keys(roles).map(id => {
    const saved = agents.find(a => a.id === id);
    if (id !== "combined" || saved) return saved;
    const tl = agents.find(a => a.id === "tl");
    return tl && { ...tl, id, name: roles[id], description: "低风险需求合并规划与开发时使用。", inherited: true };
  }).filter(Boolean);
  rows.push(...agents.filter(a => !Object.hasOwn(roles, a.id)));
  return <div className="panel model-list">
    <div className="model-row model-head"><span>工作类型</span><span>模型与账号</span><span>Effort</span><span /></div>
    {rows.map(a => {
      const profile = profiles.find(p => p.id === (a.account || "default") && p.provider === ({ OpenAI: "codex", Anthropic: "claude", Google: "gemini" })[a.provider]);
      return <button key={a.id} className="model-row" onClick={() => edit(a)}>
        <span><b>{roles[a.id] || a.name}</b><small>{a.inherited ? "沿用 Planner" : a.id}</small></span>
        <span><b>{a.model || "待设置"}</b><small>{[a.provider, profile?.label || a.account || "默认账号"].filter(Boolean).join(" · ")}</small></span>
        <span>{a.effort || "—"}</span><ChevronRight /></button>;
    })}
    {!rows.length && <p className="padded">先在 Agent 团队添加成员。</p>}
  </div>;
}
export function WorkflowSettings({ saved, run, busy }) {
  const [s, set] = useState(saved), [confirmed, confirm] = useState(false);
  if (!s) return null;
  const field = name => ({ value: s[name], onChange: e => { set({ ...s, [name]: e.target.value }); confirm(false); } });
  const web = ["web", "both"].includes(s.target), mac = ["mac", "both"].includes(s.target);
  return <form className="panel padded feature-settings" onSubmit={e => {
    e.preventDefault();
    run("saveWorkflow", { settings: s, revision: saved.revision, confirmed });
  }}>
    <h2>开发流程与验收</h2>
    <div className="twocol">
      <label>风险容忍度<select {...field("risk")}>{Object.entries(riskNames).map(([id, label]) => <option value={id} key={id}>{label}</option>)}</select></label>
      <label>交付目标<select {...field("target")}>{Object.entries(targetNames).map(([id, label]) => <option value={id} key={id}>{label}</option>)}</select></label>
    </div>
    <p>{reason[s.risk]} 必需行为、核心功能与数据安全始终阻断交付。</p>
    <label className="wf-check"><input type="checkbox" checked={s.merged} onChange={e => set({ ...s, merged: e.target.checked })} />
      低风险任务允许 Planner 与 Developer 使用同一模型、同一会话</label>
    {web && <div className="twocol"><label>npm 构建脚本<input {...field("build")} required /></label>
      <label>静态产物目录<input {...field("output")} required /></label></div>}
    {mac && <label>Xcode Scheme 或 AgentDesk<input {...field("macScheme")} required placeholder="MyApp" /></label>}
    {(web || mac) && <><p>需要 L3 或更高权限。{web && "Web 在隔离容器中构建，仅在本机提供静态预览。"}
      {mac && "Mac 将在本机执行项目构建脚本和应用，只对受信仓库启用。"} 修改构建配置会使旧预览失效。</p>
      <label className="wf-check"><input type="checkbox" checked={confirmed} onChange={e => confirm(e.target.checked)} required />授权本项目在本机准备和启动上述验收版本</label></>}
    <div><button className="btn primary" disabled={busy}>保存开发流程</button></div>
  </form>;
}
export function featureLabel(f) {
  const v = f?.v7;
  if (!v) return "";
  if (f.phase === "BLOCKED" || f.phase === "NEEDS_HUMAN_REVIEW") return {
    question: "待补充需求", confirm: "待确认方案", audit:"核查测试有效性", unverified: "未验证", paused: "已暂停"
  }[v.state] || "需要处理";
  return { trial: "待整体验收", accepted: "已签收", cancelled: "已取消" }[v.state] || "";
}

const issueNames = { fix: "阻断", accept: "接受风险", defer: "延期", verified: "已解决", backlog: "测试待办" };
export function Issues({ issues }) {
  return <div className="wf-issues">{issues.map(i => <div key={i.id}>
    <b>{i.id} · {i.level === "idea" ? "建议" : i.level} · {issueNames[i.status]} · {i.platform}</b>
    <p>{i.action} — {i.actual}</p><small>{i.reason}{i.workaround && " · 临时办法 " + i.workaround}{i.resolvedBy && " · " + i.resolvedBy}</small>
  </div>)}</div>;
}

export function FeatureDetail({ flow, current, busy, run }) {
  const v = flow.v7, plan = v.plan, c = v.candidate;
  const [message, setMessage] = useState(""), [error, setError] = useState(""), [link, setLink] = useState("");
  const base = { taskId: flow.id, expectedAt: current.updatedAt, planRevision: v.planRevision, candidateId: c?.id };
  const decide = decision => run("workflowDecision", { ...base, message: message.trim(), decision });
  const feedback = ["confirm", "question", "trial"].includes(v.state) || (v.state === "unverified" && flow.level >= 3);
  const pending = v.state === "confirm", trial = v.state === "trial";
  const action = trial ? "reject" : v.state === "unverified" ? "prepare" : "refine";
  const unresolved = v.issues.filter(i => ["defer", "accept", "fix"].includes(i.status));
  const isDone = item => v.tickets.some(t => t.outcome === "通过" && plan.parts[t.part - 1]?.items.includes(item));
  async function open(platform) {
    setError("");
    try {
      const result = await window.desk("openPreview", { ...base, platform, projectId: current.projectId });
      if (result.url && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(result.url)) {
        setLink(result.url);
        window.open(result.url, "_blank", "noopener,noreferrer");
      }
    } catch (e) { setError(e.message); }
  }
  return <section className="feature-detail">
    <div className="flex"><h3><GitBranch /> {featureLabel(flow) || "功能计划"}</h3>
      <small>{riskNames[v.settings.risk]} · {targetNames[v.settings.target]}</small></div>
    {v.localBuild && <p>已安装版本 {v.localBuild.slice(0, 10)} · 仅本机验收，不推送或部署远端。</p>}
    {plan?.question && <p>{plan.question}</p>}
    {plan?.goal && <><b>{plan.goal}</b>
      <p>{v.merged ? "合并规划与开发" : "独立规划与开发"} · 独立 Tester · {plan.parts.length} 张开发票 · L{v.localBuild ? Math.min(3, flow.level) : flow.level}</p>
      <h3>必须满足</h3><ol>{plan.must.map(s => <li key={s}>{s}</li>)}</ol>
      {!!plan.edges?.length && <><h3>{pending?"请核对功能边界":"已确认的功能边界"}</h3>
        {plan.edges.map((e,i)=><p key={i}>Must {e.must} · {e.source}　{e.behavior}</p>)}
        {pending && <small>确认后这些行为将与需求一同锁定。如有分歧，请在下方补充或修改需求。</small>}</>}
      {[[plan.should, "期望满足"], [plan.optional, "可选改进"], [plan.excluded, "本次范围外"]].map(([items, title]) =>
        items.length > 0 && <p key={title}><b>{title}</b>　{items.join("、")}</p>)}
      <details open={pending || current.status === "running"}><summary>执行清单 · {plan.checklist.filter((_, i) => isDone(i + 1)).length}/{plan.checklist.length}</summary>
        {plan.parts.map((part, n) => <div key={n}>
          {plan.parts.length > 1 && <p>T{n + 1} · {part.title} · {({ delivery: "单独交付", parallel: "可并行", dependency: "依赖排程" })[part.reason]}</p>}
          {part.items.map(i => <div className="wf-item" key={i}>{isDone(i) ? <CheckCircle2 /> : <Circle />}{plan.checklist[i - 1]}</div>)}
        </div>)}</details></>}
    {v.tickets.map(t => <details key={t.id}><summary>{t.id} · {t.title} · {t.outcome || "处理中"}</summary>
      <small>{[t.origin && "来自 " + t.origin, t.session && "会话 " + t.session, t.model, t.version?.slice(0, 12)].filter(Boolean).join(" · ")}</small>
      {t.precheck && <p>测试预检 · {t.precheck.passed===null?"未授权":t.precheck.passed?"通过":"未通过"}
        {!!t.precheck.risks.length && " · 需关注控件定位 "+t.precheck.risks.join("、")}</p>}
      {v.suiteHistory.find(s => s.ticket === t.id)?.cases.map(k => <p key={k.id}>{k.id} · {k.platform}　{k.input} → {k.expected}</p>)}
      {t.checks.map((r, i) => <p key={i}>{t.type==="V"?"同版对照":"自检"} {i + 1} · {r.passed === null ? "未运行" : r.passed ? "通过" : "未通过"}</p>)}
      {t.verdicts?.map((r, i) => <p key={i}>{r.role} · {r.evidence}</p>)}</details>)}
    {v.tickets.length > 0 && <small>{v.sessions.length} 个开发会话 · 剩余 {v.remaining} 次自动操作</small>}
    {v.auditable && <section><h3>核查冻结测试</h3><p>在原候选上复现失败，仅可核查一次。不修改产品或原测试。对照通过后沿用剩余额度完成独立验证和只读审查。</p>
      <button type="button" className="btn" disabled={busy} onClick={()=>run("workflowDecision",{...base,decision:"audit",tree:flow.codeVersion,contract:v.tickets.at(-1).contract})}>核查测试有效性</button></section>}
    {v.validity && <section><h3>测试有效性 · {v.validity.source} {v.validity.proof && "→ "+v.validity.proof}</h3>
      <p>{v.validity.reason || (v.validity.replay?"对照与独立复测一致":v.validity.observations?"对照通过，待独立验证":"尚未取得完整证据")}</p>
      {v.validity.observations?.map(o=><p key={o.id}>{o.id} · {o.kind==="disclosure"?"折叠控件":"模型配置入口"} · 匹配数 {o.before} → {o.after}</p>)}
      <small>候选 {v.validity.tree.slice(0,10)} · 原测试 {v.validity.originalHash.slice(0,10)} {v.validity.effectiveHash && " · 补证 "+v.validity.effectiveHash.slice(0,10)}</small></section>}
    {unresolved.length > 0 && <><h3>未修复问题 · {unresolved.length}</h3><Issues issues={unresolved} /></>}
    <Issues issues={v.issues.filter(i => !unresolved.includes(i))} />
    {v.pending && v.state === "paused" && <p>待核对操作 · {v.pending.name}，请检查实际结果后再继续。</p>}
    {pending && <p>确认后将锁定范围和风险档，先冻结测试，再开始开发。最多 {flow.config.maxCalls} 次模型调用。
      {flow.level === 2 && "L2 不能执行测试，交付将标记为未验证。"}
      {!v.localBuild && flow.level === 4 && "将推送分支并建立草稿 PR。"}
      {!v.localBuild && flow.level === 5 && "已授权 L5 自动合并并部署预发布，执行发生在人工验收前。"}</p>}
    {v.operations.some(o=>o.materials) && <details><summary>源码取用记录</summary>
      {v.operations.filter(o=>o.materials).map(o=><p key={o.number}>{o.ticket} · {o.name} · {o.materials.characters} 字符 · {o.usage?.total ?? "…"} Token
        {o.materials.partial && <small> · 已按预算筛选</small>}
        {o.materials.retryOf && <small> · 复用操作 {o.materials.retryOf} 的片段纠正补丁，不再补料</small>}
        {o.requested && <small> 请求 {o.requested.files.join("、")} {o.requested.symbol} · 新增 {o.newLines ?? 0} 行</small>}</p>)}
    </details>}
    {v.resumable && <section>
      <h3>从写入前的检查点继续</h3>
      <p>{flow.reason}。沿用原方案与剩余额度，最多恢复三次。</p>
      <label>补充授权源码范围<textarea rows="2" value={message} maxLength={1800}
        placeholder="如 src/app.js:10-40，每行一项" onChange={e=>setMessage(e.target.value)} /></label>
      <div className="wf-buttons">
        <button type="button" className="btn" disabled={busy || !message.trim()} onClick={()=>decide("resume")}>补充后继续</button>
        {v.installedBuild && <button type="button" className="btn primary" disabled={busy}
          onClick={()=>run("workflowDecision",{...base,decision:"resume",message:message.trim(),installedBuild:v.installedBuild})}>用已安装版本继续 · 仅本地交付</button>}
      </div>
    </section>}
    {trial && <><h3>候选版本 · {c.id.slice(0, 12)}</h3>
      {!unresolved.length && <p>本版本无已知未修复缺陷。</p>}
      {c.target === "workspace" && <p>本次交付隔离工作区，路径见交付汇总。</p>}
      <div className="wf-buttons">
        {c.web && <button type="button" className="btn" onClick={() => open("web")}><Globe />验收网页版</button>}
        {c.mac && <button type="button" className="btn" onClick={() => open("mac")}><Monitor />验收 Mac 版</button>}
      </div>
      {link && <a href={link} target="_blank" rel="noreferrer">打开已验证的本机网页</a>}
      {error && <div role="alert">{error}</div>}</>}
    {feedback && <>
      <label>{trial ? "拒收反馈" : action === "prepare" ? "环境恢复证据" : "补充或修改需求"}
        <textarea rows={2} maxLength={1800} value={message} onChange={e => setMessage(e.target.value)}
          placeholder={trial ? "填写平台、操作、预期和实际结果" : pending ? "方案无误可直接确认" : "请填写补充信息"} /></label>
      <div className="wf-buttons">
        <button type="button" className="btn" disabled={busy || !message.trim()} onClick={() => decide(action)}>
          {trial ? "拒收并登记" : action === "prepare" ? "重新准备验收" : "补充后重新规划"}</button>
        {pending && <button type="button" disabled={busy || !!message.trim()} className="btn primary" onClick={() => decide("confirm")}>确认方案并开发</button>}
        {trial && <button type="button" disabled={busy || !!message.trim()} className="btn primary" onClick={() => run("updateTask",
          { ...base, status: "done", message: "用户确认验收版本 " + c.id.slice(0, 12) })}>验收通过</button>}
      </div></>}
  </section>;
}
export function TestBacklog({ flows, tasks, show }) {
  const entries = flows.flatMap(f => (f.v7?.issues || []).filter(i => ["backlog", "defer", "accept"].includes(i.status)).map(i => ({ i, f })));
  if (!entries.length) return null;
  return <details className="panel test-backlog"><summary>测试待办与遗留问题 · {entries.length}</summary>
    {entries.map(({ f, i }) => <button key={f.id + i.id} onClick={() => show(tasks.find(t => t.id === f.id))} disabled={!tasks.some(t => t.id === f.id)}>
      <span>{f.title} · {issueNames[i.status]}</span><b>{i.action} — {i.actual}</b><ChevronRight /></button>)}</details>;
}
