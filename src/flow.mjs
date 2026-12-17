import { randomUUID } from "node:crypto";
import { check, digest, estimateTokens, iso, parseJSON, projectId } from "./util.mjs";
import { tx } from "./db.mjs";
import * as bridge from "./bridge.mjs";

export const defaults = Object.freeze({
  featureTokens: 600000, projectTokens: 0, bugTokens: 300000, agentTokens: 500000, requestTokens: 120000, maxCalls: 60, maxMinutes: 90,
  maxRepairs: 5, maxBugFixes: 3, maxNoProgress: 2, maxDisputes: 2, maxArbitrations: 1, maxPostFix: 1, maxReviews: 2, maxApiRetries: 2,
  maxDesigns: 2, maxUSD: 0, usdPerMillion: 0, economy: 1,
});
export const sizes = { bug: 20000, ui: 60000, api: 80000, feature: 100000, complex: 200000, design: 60000, refactor: 100000 };
// Output reserved per role, thinking included: a developer answer measured 26,469 output tokens, 20,390 of them thinking.
const reserves = { fullstack: 24000, refactor: 24000, architect: 4000, arbitrator: 1500, review: 2000, tester: 2000 };
export const outputReserve = (role) => reserves[role] ?? 4000;
// Short Codex replies still incur the CLI's fixed context. Allow for it even on a verdict.
export function callReserve(role, provider, repair = false, economy = false) {
  const allowance = repair && ["fullstack", "refactor"].includes(role) ? 12000 : outputReserve(role);
  const overhead = provider === "codex" ? (economy ? 3500 : 5500) : 0;
  return Math.max(allowance, overhead);
}
export const focusedRepair = f => !!(f?.config.economy && f.codeVersion && f.activeBug &&
  f.bugs.some(b => b.id === f.activeBug && b.status === "OPEN" && b.testId !== "implementation"));
const fmt = (n) => Math.round(n).toLocaleString("en-US"), stop = (reason) => check(false, reason);
const tighten = (c, k, v) => (c[k] = Math.min(c[k] || Infinity, v));

export function saveGovernance(db, p, config) {
  check(config && typeof config === "object" && !Array.isArray(config), "治理设置无效");
  for (const [k, v] of Object.entries(config)) {
    const usd = /usd/i.test(k);
    check(Object.hasOwn(defaults, k) && v >= 0 && v <= (k === "economy" ? 1 : 1e9) && (usd ? Number.isFinite(v) : Number.isSafeInteger(v)) &&
      (v || usd || ["projectTokens", "economy"].includes(k)), "治理限额无效");
  }
  const next = { ...defaults, ...config };
  check(!next.maxUSD || next.usdPerMillion, "费用上限需填写每百万 Token 估价");
  db.prepare("INSERT OR REPLACE INTO limits3 VALUES(?,?)").run(p, JSON.stringify(next));
}
function configFor(db, p, path, size = "feature") {
  const localConfig = { ...defaults, ...JSON.parse(db.prepare("SELECT json FROM limits3 WHERE project=?").get(p)?.json ?? "{}") };
  const config = { ...localConfig };
  if (Object.hasOwn(sizes, size)) {
    config.featureTokens = Math.max(1, Math.floor((config.featureTokens * sizes[size]) / 100000));
    // Larger sizes also give the developer more room: one member does most of the work of a complex feature.
    if (sizes[size] > 100000) config.agentTokens = Math.floor((config.agentTokens * sizes[size]) / 100000);
  }
  for (const [k, v] of Object.entries(path ? bridge.readLimits(path) : {}))
    if (Object.hasOwn(defaults, k) && k !== "usdPerMillion" && v > 0) tighten(config, k, v);
  return { config, localConfig };
}
export function readFlow(db, p, id) {
  const raw = db.prepare("SELECT json FROM flows3 WHERE project=? AND id=?").get(p, id);
  return raw ? JSON.parse(raw.json) : null;
}
function write(db, p, f) {
  f.updatedAt = iso();
  db.prepare("INSERT OR REPLACE INTO flows3 VALUES(?,?,?)").run(p, f.id, JSON.stringify(f));
  return f;
}
const edges = {
  CREATED: "ANALYSIS", ANALYSIS: "DESIGN LOCKED VALIDATING", DESIGN: "LOCKED", LOCKED: "DEVELOPING TESTING VALIDATING",
  DEVELOPING: "TESTING TRIAGE REVIEW VALIDATING", TESTING: "REVIEW TRIAGE VALIDATING", TRIAGE: "ARBITRATION FIXING",
  ARBITRATION: "FIXING TESTING VALIDATING", FIXING: "TESTING TRIAGE REVIEW DEVELOPING", REVIEW: "TRIAGE VALIDATING",
  VALIDATING: "TRIAGE DELIVERING", AWAITING_ACCEPTANCE: "COMPLETED",
};
function transition(f, phase, patch = {}) {
  const reqs = patch.requirements, old = f.requirements.at(-1);
  if (reqs) {
    check(!old?.locked || JSON.stringify(old) === JSON.stringify(reqs.at(-1)), "已锁定需求不可覆盖");
    check(reqs.length && reqs.every((r) => r.locked === true && r.version > 0 && r.brief?.trim()), "缺少可核验需求");
  }
  check(phase !== "LOCKED" || reqs || old, "缺少需求锁");
  check(!["id", "calls", "tokens", "config", "deadline", "history", "level"].some((k) => Object.hasOwn(patch, k)), "禁止修改调度记录");
  if (phase !== f.phase) {
    check(edges[f.phase]?.split(" ").includes(phase), "无效执行阶段 " + f.phase + " → " + phase);
    f.history.push({ phase, at: iso(), reason: patch.reason || "" });
  }
  return Object.assign(f, patch, { phase });
}
export function planFeature(db, project, id, title, size = "feature", level = 0) {
  check(Object.hasOwn(sizes, size), "未知任务规模");
  const { config } = configFor(db, project.id, project.path, size);
  return write(db, project.id, { id, title, size, level, config, phase: "CREATED", calls: 0, tokens: 0, repairs: 0, delivery: "",
    bugs: [], requirements: [], decisions: [], backlog: [], history: [{ phase: "CREATED", at: iso() }] });
}
export function resumeTask(db, project, id) {
  const f = readFlow(db, project.id, id);
  if (!f) return;
  check(["NEEDS_HUMAN_REVIEW", "BUDGET_EXHAUSTED", "BLOCKED"].includes(f.phase) && !f.shipping, "任务不可重启，请核实交付记录");
  const c = (f.config = configFor(db, project.id, project.path, f.size).config);
  if (f.calls >= c.maxCalls || f.tokens >= 0.95 * c.featureTokens || f.repairs > c.maxRepairs) stop("用量已达上限，请在执行治理追加预算");
  delete f.exhausted;
  Object.assign(f, { phase: "CREATED", reason: "" }).history.push({ phase: "CREATED", at: iso(), reason: "用户恢复，沿用已有计数" });
  write(db, project.id, f);
}
export function activate(db, p, id, path, title, level = 0) {
  const f = readFlow(db, p, id) ?? planFeature(db, { id: p, path }, id, title, "feature", level);
  f.deadline = Date.now() + f.config.maxMinutes * 60000;
  write(db, p, transition(f, "ANALYSIS"));
  return true;
}
const proofs = ["已验证", "已提交 PR", "已部署预发布"], gaps = ["缺少版本验证", "交付未完成", "未验证预发布环境"];
export function checkpoint(db, p, id, status, reason) {
  const f = readFlow(db, p, id);
  if (!f) return;
  const phase = status === "review" ? "AWAITING_ACCEPTANCE" : status === "cancelled" ? "CANCELLED"
    : f.exhausted ? "BUDGET_EXHAUSTED" : status === "blocked" ? "BLOCKED" : "NEEDS_HUMAN_REVIEW";
  if (status === "review") {
    if (f.exhausted || Date.now() >= f.deadline) stop(f.exhausted || "执行超时");
    if (f.level >= 2 && f.phase !== "DELIVERING") stop("流程未到交付阶段");
    if (f.level >= 2 && !f.delivery) stop("缺少实现证据");
    for (let n = 3; n <= Math.min(f.level, 5); n++) if (!proofs.slice(n - 3).includes(f.delivery)) stop(gaps[n - 3]);
    f.delivery ||= "仅方案 · 未改代码";
    reason = "";
  }
  f.shipping ||= f.phase === "DELIVERING" && f.level >= 4;
  const at = iso(), { tokens, calls, codeVersion, repairs } = f;
  f.reason = f.exhausted || reason.slice(0, 500);
  f.phase = phase;
  f.history.push({ phase, reason: f.reason, at });
  const remaining = f.bugs.filter((b) => b.status !== "VERIFIED").map((b) => b.id);
  f.checkpoint = { phase, reason: f.reason, at, tokens, calls, codeVersion, repairs, remaining };
  db.prepare("UPDATE ledger3 SET state='unknown' WHERE project=? AND feature=? AND state='held'").run(p, id);
  write(db, p, f);
}
export function accept(db, p, id) {
  const f = readFlow(db, p, id);
  if (f) write(db, p, transition(f, "COMPLETED"));
}
function owned(db, job) {
  const f = readFlow(db, job.projectId, job.id);
  check(f && db.prepare("SELECT 1 FROM requirements WHERE project=? AND id=? AND token=? AND state='running' AND deadline>?")
    .get(job.projectId, job.id, job.token, Date.now()), "执行已失效");
  if (f.deadline <= Date.now()) stop("已到执行时限");
  if (f.exhausted) stop(f.exhausted);
  return f;
}
export function getFlow(job) {
  if (!job?.governance) return null;
  const data = () => tx((db) => owned(db, job));
  const step = (phase, patch) => tx((db) => {
    const f = owned(db, job);
    return write(db, job.projectId, transition(f, phase ?? f.phase, patch));
  });
  return { config: data().config, data, step, update: (patch) => step(null, patch), check: data };
}

const usage = (db, p, f, r, b) => db.prepare(`SELECT total(tokens) total, total(tokens) FILTER (WHERE feature=:f) spent,
  total(tokens) FILTER (WHERE feature=:f AND role=:r) agent, total(tokens) FILTER (WHERE feature=:f AND bug=:b) perBug,
  total(cost) FILTER (WHERE feature=:f) usd, count(*) FILTER (WHERE feature=:f) calls FROM ledger3 WHERE project=:p`).get({ p, f, r, b });
// Tokens one role has used on a requirement, for forecasts.
export const memberUsage = (project, feature, role) => tx((db) => usage(db, project, feature, role, "").agent, "READ");
export function reserveBudget(path, job, feature, role, route, prompt) {
  const p = projectId(path), id = randomUUID();
  const result = tx((db) => {
    const f = job ? owned(db, job) : null;
    check(!job || job.projectId === p, "项目身份错误");
    const c = configFor(db, p, path, f?.size).config;
    if (f) for (const k in c) {
      const v = f.config[k];
      if (k === "usdPerMillion") c[k] = Math.max(c[k], v);
      else if (v && k !== "economy") tighten(c, k, v);
    }
    const bug = f?.activeBug ?? "", { total, spent, agent, perBug, usd, calls } = usage(db, p, feature, role, bug);
    // Only a focused correction to an existing tree can use the smaller developer reserve.
    // Invalid first replies and new implementations keep the full allowance.
    const amount = estimateTokens(prompt) + callReserve(role, route.provider, focusedRepair(f), c.economy);
    const cost = c.usdPerMillion ? (amount * c.usdPerMillion) / 1e6 : null;
    if (amount > c.requestTokens)
      return { deny: "单次请求约 " + fmt(amount) + " Token，超过上限 " + fmt(c.requestTokens) + " Token。请减少上下文、拆分需求或在「执行治理」调高上限" };
    const ratio = Math.max(spent / c.featureTokens, c.projectTokens ? total / c.projectTokens : 0, c.maxUSD ? usd / c.maxUSD : 0);
    // Only a final TL call backed by all other current-tree gates may spend the closing buffer.
    const closing = role === "tl" && f?.phase === "VALIDATING" && f.codeVersion && f.requiredGates?.at(-1) === "tl" &&
      f.requiredGates.slice(0, -1).every((name) => {
        const g = f.gates?.findLast(gate => gate.name === name);
        return g?.codeVersion === f.codeVersion && g.pass === true && g.evidence;
      });
    const fraction = closing ? 1 : 0.95;
    const deny = calls >= c.maxCalls ? "模型调用次数耗尽"
      : spent + amount > c.featureTokens * fraction
        ? "需求预算不足：本次约 " + fmt(amount) + " Token，已用 " + fmt(spent) + " / 上限 " + fmt(c.featureTokens) + " Token（预留 5% 收尾）"
      : c.projectTokens && total + amount > c.projectTokens * fraction ? "项目预算不足"
      : agent + amount > c.agentTokens ? "成员预算不足：" + role + " 本次约 " + fmt(amount) + " Token，已用 " + fmt(agent) + " / 上限 " + fmt(c.agentTokens) + " Token"
      : bug && perBug + amount > c.bugTokens ? "缺陷预算不足：修复 " + bug + " 本次约 " + fmt(amount) + " Token，已用 " + fmt(perBug) + " / 单个缺陷上限 " + fmt(c.bugTokens) + " Token"
      : c.maxUSD && (!cost || cost + usd > c.maxUSD * 0.95) ? "费用预算不足或未配置费率"
      : ratio >= 0.8 && role === "content" ? "预算紧张，已停止可选任务" : "";
    if (!deny) db.prepare("INSERT INTO ledger3 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, p, feature, role, route.provider, route.account ?? "default", route.model, bug, amount, 1, cost, c.usdPerMillion, "held", Date.now());
    if (f) write(db, p, deny ? { ...f, exhausted: deny } : { ...f, calls: calls + 1, tokens: spent + amount });
    return deny ? { deny } : { id, p, feature, limits: c, deadline: f?.deadline ?? Date.now() + 60000 * c.maxMinutes };
  });
  if (result.deny) stop(result.deny);
  return result;
}
export function settleUsage(r, tokens) {
  if (r) tx((db) => {
    const row = db.prepare("SELECT * FROM ledger3 WHERE id=? AND state='held'").get(r.id);
    if (!row) return;
    const measured = Number.isSafeInteger(tokens) && tokens > 0, amount = measured ? tokens : row.tokens;
    db.prepare("UPDATE ledger3 SET state=?,estimated=?,tokens=?,cost=? WHERE id=?")
      .run(measured ? "settled" : "unknown", +!measured, amount, row.rate ? (amount * row.rate) / 1e6 : null, r.id);
    const f = readFlow(db, r.p, r.feature);
    if (!f) return;
    f.tokens += amount - row.tokens;
    const l = r.limits ?? f.config, t = usage(db, r.p, r.feature, row.role, row.bug);
    // Member, bug and project limits are enforced before each call (reserveBudget), so going over here only stops the next
    // call. Marking the flow exhausted after the fact threw away answers already paid for. The requirement total and the
    // cost ceiling stay hard limits.
    // The 5% buffer stops new dispatches. A final verdict that actually fits the hard cap
    // must still be validated and saved, even when it consumed some of that buffer.
    if (f.tokens > l.featureTokens) f.exhausted = "需求预算不足，已保存执行记录";
    if (l.projectTokens && t.total > l.projectTokens) f.exhausted = "项目预算不足，已保存执行记录";
    if (l.maxUSD && t.usd >= l.maxUSD * 0.95) f.exhausted = "费用预算耗尽";
    write(db, r.p, f);
  });
}
export function snapshotGovernance(db, project, linked) {
  const local = db.prepare("SELECT json FROM flows3 WHERE project=? ORDER BY rowid DESC").all(project.id).map((r) => {
    const f = JSON.parse(r.json);
    delete f.packets;
    for (const b of f.bugs ?? []) b.observations = b.observations?.slice(-2);
    return f;
  });
  let shared = [], limits, warning;
  try {
    limits = configFor(db, project.id, linked ? project.path : null);
    if (linked) shared = bridge.readSharedFlows(project.path);
  } catch {
    warning = "共享治理资料无法读取，请检查协议";
    limits = configFor(db, project.id, null);
  }
  const usage = db.prepare(`SELECT feature,role,account,provider,model,SUM(tokens) tokens,MAX(estimated) estimated,
    CASE WHEN COUNT(cost)=COUNT(*) THEN SUM(cost) END cost,COUNT(*) calls FROM ledger3 WHERE project=? GROUP BY 1,2,3,4,5`)
    .all(project.id).map((x) => ({ ...x, estimated: !!x.estimated }));
  return { ...limits, warning, usage, flows: local.concat(shared.filter((f) => !local.some((l) => l.id === f.id))) };
}
export function syncFlow(db, p, id) {
  const link = bridge.boundProject(db, p), f = readFlow(db, p, id);
  if (!link || !f) return;
  try {
    bridge.shareFlow(link.path, f, link.expectedProject);
  } catch {
    write(db, p, { ...f, syncError: "共享检查点写入失败，保留本机记录" });
  }
}

function registerBug(data, failure) {
  const { kind, testId, component, evidence, codeVersion } = failure, text = evidence ?? "";
  const test = text.match(/^\s*(?:not ok \d+\s*-|FAIL|✗|×)\s+([^\n]{1,180})/im)?.[1];
  const signature = (test || text.match(/\b\w*(?:Error|Exception)\b/)?.[0] || kind)
    .replace(/\b(?:[a-f0-9]{8,}|\d+(?:\.\d+)?(?:ms|s)?)\b/gi, "#").replace(/\s+/g, " ").trim().toLowerCase();
  const fingerprint = digest(JSON.stringify([kind, testId, component, signature])), bugs = structuredClone(data.bugs);
  let bug = bugs.find((b) => b.fingerprint === fingerprint);
  if (bug) {
    bug.noProgressCount++;
    if (["review", "tester", "tl"].includes(bug.kind)) bug.disputeCount++;
  } else bugs.push((bug = {
    id: "BUG-" + (bugs.length + 1), fingerprint, kind, requirementVersion: data.requirements.at(-1)?.version, testId, component,
    title: failure.title, retryCount: 0, noProgressCount: 0, disputeCount: 0, arbitrationCount: 0, postFixes: 0, attemptedSolutions: [], observations: [],
  }));
  check(bug.status !== "VERIFIED" || codeVersion !== bug.verifiedAt || bug.evidence !== evidence, "已核验问题需新的复现证据才能重开");
  const repeat = bug.attemptedSolutions.includes(codeVersion);
  Object.assign(bug, { status: "OPEN", codeVersion, evidence }).attemptedSolutions.push(codeVersion);
  bug.observations = [...bug.observations, { at: iso(), codeVersion, evidence }].slice(-3);
  return { bug, bugs, repeat };
}
export function addGate(flow, name, pass, evidence, complete = false) {
  if (!flow) return;
  const { gates = [], codeVersion } = flow.data();
  flow.update({ gates: [...gates, { name, pass, evidence, codeVersion, ...(complete && { complete }) }] });
}
export function validateCompletion(data, required, version) {
  const req = data.requirements.at(-1);
  check(/^[a-f0-9]{40,64}$/.test(version) && data.codeVersion === version && req?.locked && required.length &&
    JSON.stringify(required) === JSON.stringify(req.requiredGates), "最终版本与需求或审查证据不一致");
  for (const name of required) {
    const gate = data.gates.findLast((g) => g.name === name);
    check(gate?.pass === true && gate.codeVersion === version && gate.evidence, "缺少当前版本验收证据：" + name);
  }
  return data.bugs.map((bug) => {
    check(required.includes(bug.testId), "仍有未验证的阻塞项");
    return { ...bug, status: "VERIFIED", verifiedAt: version };
  });
}
const verdicts = ["FIX_REQUIRED", "INVALID_BUG", "TEST_CASE_INCORRECT", "ENVIRONMENT_ISSUE", "REQUIREMENT_AMBIGUOUS", "HUMAN_REVIEW_REQUIRED"];
export async function triage({ flow, failure, ask, stage, finishStage, patch, notes = [] }) {
  const data = flow.data(), cfg = flow.config, { bugs, bug, repeat } = registerBug(data, failure);
  const stalled = data.activeBug && !failure.progress ? (data.stalled ?? 0) + 1 : 0;
  flow.step("TRIAGE", { bugs, activeBug: bug.id, stalled });
  check(!data.bugs.some((b) => b.id === data.activeBug && b.postFixes && !failure.progress), "仲裁后修复仍未通过，需人工复核");
  check(data.repairs < cfg.maxRepairs, "已达功能修复上限，已保留现场");
  let advice = "";
  const stuck = bug.retryCount >= cfg.maxBugFixes || bug.noProgressCount >= cfg.maxNoProgress || stalled >= cfg.maxNoProgress;
  if (repeat || stuck || bug.disputeCount >= cfg.maxDisputes) {
    check(bug.arbitrationCount < Math.min(cfg.maxArbitrations, 1), "仲裁后修复未通过，需人工复核");
    bug.arbitrationCount++;
    flow.step("ARBITRATION", { bugs });
    const id = stage("arbitrator", "独立仲裁", bug.id + " · " + bug.testId), req = data.requirements.at(-1);
    const answer = parseJSON(await ask(id, "arbitrator", "独立仲裁",
      "Rule independently from the frozen requirement, the client's notes (they win over the requirement), bug history, diff and test results only; " +
        'you may not change requirements, waive gates or add budget. Output only JSON {"decision":"' + verdicts.join("|") +
        '","reason":"evidence and recommended action, ≤300 Chinese characters"}',
      { requirement: { brief: req?.brief, acceptance: req?.acceptance }, ...(notes.length && { clientNotes: notes }),
        bug: { id: bug.id, kind: bug.kind, testId: bug.testId, retries: bug.retryCount, evidence: bug.evidence?.slice(-1500) },
        decisions: data.decisions.slice(-3).map((d) => d.decision + "：" + d.reason.slice(0, 200)), patch: patch?.slice(0, 6000) }));
    const { decision, reason } = answer ?? {};
    check(verdicts.includes(decision) && typeof reason === "string" && reason.trim() && reason.length <= 2000, "仲裁无有效结论，需人工复核");
    flow.update({ decisions: [...data.decisions,
      { id: "DEC-" + (data.decisions.length + 1), bugId: bug.id, codeVersion: bug.codeVersion, decision, reason }] });
    finishStage(id, decision + " · " + reason);
    check(decision === "FIX_REQUIRED", "仲裁暂停 · " + decision + " · " + reason);
    check(bug.postFixes < Math.min(1, cfg.maxPostFix), "仲裁后修复额度不足");
    bug.postFixes++;
    advice = reason;
  }
  check(!["review", "tl"].includes(failure.kind) || (data.reviews ?? 0) < cfg.maxReviews, "达到独立审查上限，需人工复核");
  bug.retryCount++;
  flow.step("FIXING", { bugs, repairs: data.repairs + 1 });
  return advice;
}
