import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { agentDeskHome, projectId } from "./events.mjs";
import * as bridge from "./bridge.mjs";

export const defaults = Object.freeze({
  featureTokens: 100000,
  projectTokens: 0,
  bugTokens: 20000,
  agentTokens: 80000,
  requestTokens: 60000,
  maxCalls: 25,
  maxMinutes: 30,
  maxRepairs: 5,
  maxBugFixes: 3,
  maxNoProgress: 2,
  maxDisputes: 2,
  maxArbitrations: 1,
  maxPostFix: 1,
  maxReviews: 2,
  maxApiRetries: 2,
  maxDesigns: 2,
  maxUSD: 0,
  usdPerMillion: 0,
});
export const sizes = {
  bug: 20000,
  ui: 60000,
  api: 80000,
  feature: 100000,
  complex: 200000,
  design: 60000,
  refactor: 100000,
};
const iso = () => new Date().toISOString();
const fmt = (n) => Math.round(n).toLocaleString("en-US");
// Roughly one token per CJK or other non-ASCII character, and one per 3.5 ASCII
// characters. Code and JSON tokenize at 3 to 4 characters, so this stays on the safe side
// without doubling the size of English source the way bytes / 2 did.
export function estimateTokens(text) {
  const s = String(text ?? "");
  let other = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) other++;
  return Math.ceil((s.length - other) / 3.5 + other);
}
// Output held back for each call on top of the prompt.
const reserves = {
  fullstack: 8000,
  refactor: 8000,
  architect: 4000,
  arbitrator: 1500,
  summarizer: 800,
  review: 2000,
  tester: 2000,
};
export const outputReserve = (role) => reserves[role] ?? 4000;
const stop = (publicReason) => {
  throw Object.assign(Error(publicReason), { publicReason });
};
export function initGovernance(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS limits3(project TEXT PRIMARY KEY,json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS flows3(project TEXT,id TEXT,json TEXT NOT NULL,PRIMARY KEY(project,id));
 CREATE TABLE IF NOT EXISTS ledger3(id TEXT PRIMARY KEY,project TEXT,feature TEXT,role TEXT,provider TEXT,account TEXT,model TEXT,bug TEXT,tokens INTEGER,estimated INTEGER,cost REAL,rate REAL,state TEXT,at INTEGER);
 CREATE INDEX IF NOT EXISTS ledgerByFeature ON ledger3(project,feature,role);`);
}
export function saveGovernance(db, p, config) {
  if (!config || typeof config !== "object" || Array.isArray(config))
    stop("治理设置格式错误");
  for (const [k, v] of Object.entries(config)) {
    if (
      !Object.hasOwn(defaults, k) ||
      !Number.isFinite(v) ||
      v > 1e9 ||
      v < 0 ||
      (!v && defaults[k]) ||
      (!["usdPerMillion", "maxUSD"].includes(k) && !Number.isSafeInteger(v))
    )
      stop("治理限额无效");
  }
  const next = { ...defaults, ...config };
  if (next.maxUSD && !next.usdPerMillion)
    stop("设置费用上限时请填写每百万 Token 的保守估价");
  db.prepare("INSERT OR REPLACE INTO limits3 VALUES(?,?)").run(p, JSON.stringify(next));
}
function configFor(db, p, path, size = "feature") {
  const localConfig = {
    ...defaults,
    ...JSON.parse(
      db.prepare("SELECT json FROM limits3 WHERE project=?").get(p)?.json ?? "{}",
    ),
  };
  const config = { ...localConfig };
  if (Object.hasOwn(sizes, size))
    config.featureTokens = Math.max(
      1,
      Math.floor((config.featureTokens * sizes[size]) / 100000),
    );
  const caps = path ? bridge.readLimits?.(path) : null;
  for (const [k, v] of Object.entries(caps ?? {})) {
    if (Object.hasOwn(defaults, k) && k !== "usdPerMillion" && Number.isFinite(v) && v > 0)
      config[k] = Math.min(config[k] || Infinity, v);
  }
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
  CREATED: ["ANALYSIS"],
  ANALYSIS: ["DESIGN", "LOCKED", "VALIDATING"],
  DESIGN: ["LOCKED"],
  LOCKED: ["DEVELOPING", "TESTING", "VALIDATING"],
  DEVELOPING: ["TESTING", "TRIAGE", "REVIEW", "VALIDATING"],
  TESTING: ["REVIEW", "TRIAGE", "VALIDATING"],
  TRIAGE: ["ARBITRATION", "FIXING"],
  ARBITRATION: ["FIXING", "TESTING", "VALIDATING"],
  FIXING: ["TESTING", "TRIAGE", "REVIEW", "DEVELOPING"],
  REVIEW: ["TRIAGE", "VALIDATING"],
  VALIDATING: ["TRIAGE", "DELIVERING"],
  DELIVERING: [],
  AWAITING_ACCEPTANCE: ["COMPLETED"],
};
export function lockRequirements(f, requirements) {
  const old = f.requirements.at(-1);
  if (old?.locked && JSON.stringify(old) !== JSON.stringify(requirements.at(-1)))
    stop("已锁定的需求不可覆盖");
  if (
    !requirements.length ||
    !requirements.every((r) => r.locked === true && r.version > 0 && r.brief?.trim())
  )
    stop("缺少可核验的需求");
}
export function transitionTask(f, phase, patch = {}) {
  if (patch.requirements) lockRequirements(f, patch.requirements);
  if (phase === "LOCKED" && !patch.requirements && !f.requirements.length)
    stop("缺少需求锁");
  if (
    ["id", "calls", "tokens", "config", "deadline", "history", "level"].some((k) =>
      Object.hasOwn(patch, k),
    )
  )
    stop("禁止修改调度记录");
  if (phase !== f.phase && !edges[f.phase]?.includes(phase))
    stop("无效执行阶段 " + f.phase + " → " + phase);
  if (phase !== f.phase) f.history.push({ phase, at: iso(), reason: patch.reason || "" });
  Object.assign(f, patch, { phase });
  return f;
}
export function planFeature(db, project, id, title, size = "feature", level = 0) {
  if (!Object.hasOwn(sizes, size)) stop("未知任务规模");
  const { config } = configFor(db, project.id, project.path, size);
  const f = {
    id,
    title,
    size,
    level,
    config,
    phase: "CREATED",
    calls: 0,
    tokens: 0,
    repairs: 0,
    delivery: "",
    bugs: [],
    requirements: [],
    decisions: [],
    backlog: [],
    history: [{ phase: "CREATED", at: iso() }],
  };
  return write(db, project.id, f);
}
export function resumeTask(db, project, id) {
  const f = readFlow(db, project.id, id);
  if (!f) return;
  if (
    !["NEEDS_HUMAN_REVIEW", "BUDGET_EXHAUSTED", "BLOCKED"].includes(f.phase) ||
    f.shipping
  )
    stop("当前任务不可重启，请先核实交付记录");
  f.config = configFor(db, project.id, project.path, f.size).config;
  if (
    f.calls >= f.config.maxCalls ||
    f.tokens >= 0.95 * f.config.featureTokens ||
    f.repairs > f.config.maxRepairs
  )
    stop("原有用量已达到上限，需在执行治理中明确追加预算");
  delete f.exhausted;
  f.phase = "CREATED";
  f.reason = "";
  f.history.push({ phase: f.phase, at: iso(), reason: "用户明确恢复，沿用已有计数" });
  return write(db, project.id, f);
}
export function activate(db, p, id, path, title, level = 0) {
  let f =
    readFlow(db, p, id) ?? planFeature(db, { id: p, path }, id, title, "feature", level);
  f.deadline = Date.now() + f.config.maxMinutes * 60000;
  write(db, p, transitionTask(f, "ANALYSIS"));
  return true;
}
export function checkpoint(db, p, id, status, reason) {
  const f = readFlow(db, p, id);
  if (!f) return;
  const phase =
    status === "review"
      ? "AWAITING_ACCEPTANCE"
      : status === "cancelled"
        ? "CANCELLED"
        : f.exhausted
          ? "BUDGET_EXHAUSTED"
          : status === "blocked"
            ? "BLOCKED"
            : "NEEDS_HUMAN_REVIEW";
  if (status === "review") {
    if (f.exhausted || Date.now() >= f.deadline) stop(f.exhausted || "执行超时");
    if (f.level >= 2 && f.phase !== "DELIVERING") stop("流程未到交付阶段");
    if (f.level >= 2 && !f.delivery) stop("缺少实现证据");
    if (f.level >= 3 && !["已验证", "已提交 PR", "已部署预发布"].includes(f.delivery))
      stop("缺少版本验证");
    if (f.level >= 4 && !["已提交 PR", "已部署预发布"].includes(f.delivery))
      stop("交付未完成");
    if (f.level >= 5 && f.delivery !== "已部署预发布") stop("未验证预发布环境");
    if (!f.delivery) f.delivery = "已分析";
    reason = "";
  }
  f.shipping ||= f.phase === "DELIVERING" && f.level >= 4;
  f.reason = f.exhausted || reason.slice(0, 500);
  f.phase = phase;
  f.history.push({ phase, reason: f.reason, at: iso() });
  f.checkpoint = {
    phase,
    reason: f.reason,
    at: iso(),
    tokens: f.tokens,
    calls: f.calls,
    codeVersion: f.codeVersion,
    repairs: f.repairs,
    remaining: f.bugs.filter((b) => b.status !== "VERIFIED").map((b) => b.id),
  };
  db.prepare(
    "UPDATE ledger3 SET state='unknown' WHERE project=? AND feature=? AND state='held'",
  ).run(p, id);
  write(db, p, f);
}
export function accept(db, p, id) {
  const f = readFlow(db, p, id);
  if (f) write(db, p, transitionTask(f, "COMPLETED"));
}
function transaction(fn) {
  const db = new DatabaseSync(join(agentDeskHome(), "desk.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    initGovernance(db);
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
function owned(db, job) {
  const f = readFlow(db, job.projectId, job.id);
  if (
    !f ||
    !db
      .prepare(
        "SELECT 1 FROM requirements WHERE project=? AND id=? AND token=? AND state='running' AND deadline>?",
      )
      .get(job.projectId, job.id, job.token, Date.now())
  )
    stop("执行已失效");
  if (f.deadline <= Date.now()) stop("已到执行时限，保存现场");
  if (f.exhausted) stop(f.exhausted);
  return f;
}
export function getFlow(job) {
  if (!job?.governance) return null;
  const data = () => transaction((db) => owned(db, job));
  const step = (phase, patch = {}) =>
    transaction((db) => {
      const f = owned(db, job);
      return write(db, job.projectId, transitionTask(f, phase ?? f.phase, patch));
    });
  return {
    config: data().config,
    data,
    step,
    update: (patch) => step(null, patch),
    check: data,
  };
}
export function reserveBudget(path, job, feature, role, route, prompt) {
  const p = projectId(realpathSync(path)),
    id = randomUUID();
  const result = transaction((db) => {
    const f = job ? owned(db, job) : null;
    if (job && job.projectId !== p) stop("项目身份错误");
    const c = configFor(db, p, path, f?.size).config;
    if (f)
      for (const key of Object.keys(c)) {
        const value = f.config[key];
        if (key === "usdPerMillion") c[key] = Math.max(c[key], value);
        else if (value) c[key] = Math.min(c[key] || Infinity, value);
      }
    const bug = f?.activeBug ?? "";
    const { total, spent, agent, perBug, usd, calls } = db
      .prepare(
        `SELECT coalesce(sum(tokens),0) total,
 coalesce(sum(tokens) FILTER (WHERE feature=?),0) spent,
 coalesce(sum(tokens) FILTER (WHERE feature=? AND role=?),0) agent,
 coalesce(sum(tokens) FILTER (WHERE feature=? AND bug=?),0) perBug,
 coalesce(sum(cost) FILTER (WHERE feature=?),0) usd,
 count(*) FILTER (WHERE feature=?) calls FROM ledger3 WHERE project=?`,
      )
      .get(feature, feature, role, feature, bug, feature, feature, p);
    const ratio = Math.max(
      spent / c.featureTokens,
      c.projectTokens ? total / c.projectTokens : 0,
      c.maxUSD ? usd / c.maxUSD : 0,
    );
    const amount = estimateTokens(prompt) + outputReserve(role);
    const cost = c.usdPerMillion ? (amount * c.usdPerMillion) / 1e6 : null;
    // One oversized request is a context problem, not spent budget. It must not
    // mark the requirement as exhausted, or the board reports 预算耗尽 at 16% use.
    if (amount > c.requestTokens)
      return {
        deny:
          "单次请求约 " +
          fmt(amount) +
          " Token，超过单次请求上限 " +
          fmt(c.requestTokens) +
          " Token。请减少上下文文件或拆分需求，或在「执行治理」调高单次请求上限",
      };
    const deny =
      calls >= c.maxCalls
        ? "模型调用次数耗尽"
        : spent + amount > c.featureTokens * 0.95
          ? "需求预算不足：本次约 " +
            fmt(amount) +
            " Token，已用 " +
            fmt(spent) +
            " / 上限 " +
            fmt(c.featureTokens) +
            " Token（预留 5% 用于收尾）"
            : c.projectTokens && total + amount > c.projectTokens * 0.95
              ? "项目预算不足"
              : agent + amount > c.agentTokens
                ? "成员预算不足"
                : bug && perBug + amount > c.bugTokens
                  ? "缺陷预算不足"
                  : c.maxUSD && (!cost || cost + usd > c.maxUSD * 0.95)
                    ? "费用预算不足或未配置费率"
                    : ratio >= 0.8 && ["summarizer", "content"].includes(role)
                      ? "预算紧张，已停止可选任务"
                      : "";
    if (deny) {
      if (f) write(db, p, { ...f, exhausted: deny });
      return { deny };
    }
    db.prepare("INSERT INTO ledger3 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      id,
      p,
      feature,
      role,
      route.provider,
      route.account ?? "default",
      route.model,
      bug,
      amount,
      1,
      cost,
      c.usdPerMillion,
      "held",
      Date.now(),
    );
    if (f) write(db, p, { ...f, calls: calls + 1, tokens: spent + amount });
    return {
      id,
      p,
      feature,
      limits: c,
      deadline: f?.deadline ?? Date.now() + 60000 * c.maxMinutes,
    };
  });
  if (result.deny) stop(result.deny);
  return result;
}
export function settleUsage(r, tokens) {
  if (!r) return;
  transaction((db) => {
    const row = db.prepare("SELECT * FROM ledger3 WHERE id=? AND state='held'").get(r.id);
    if (!row) return;
    const measured = Number.isSafeInteger(tokens) && tokens > 0;
    const amount = measured ? tokens : row.tokens;
    db.prepare("UPDATE ledger3 SET state=?,estimated=?,tokens=?,cost=? WHERE id=?").run(
      measured ? "settled" : "unknown",
      +!measured,
      amount,
      row.rate ? (amount * row.rate) / 1e6 : null,
      r.id,
    );
    const f = readFlow(db, r.p, r.feature);
    if (f) {
      f.tokens += amount - row.tokens;
      const limits = r.limits ?? f.config;
      const totals = db
        .prepare(
          `SELECT sum(tokens) total,
      sum(tokens) FILTER(WHERE feature=? AND role=?) agent,
      sum(tokens) FILTER(WHERE feature=? AND bug=?) bug FROM ledger3 WHERE project=?`,
        )
        .get(r.feature, row.role, r.feature, row.bug, r.p);
      if (
        amount > limits.requestTokens ||
        totals.agent > limits.agentTokens ||
        (row.bug && totals.bug > limits.bugTokens) ||
        (limits.projectTokens && totals.total >= limits.projectTokens * 0.95)
      )
        f.exhausted = "用量已超过执行预算，暂停交付";
      if (f.tokens >= limits.featureTokens * 0.95)
        f.exhausted = "需求预算不足，已保存执行记录";
      if (
        limits.maxUSD &&
        db
          .prepare("SELECT SUM(cost) cost FROM ledger3 WHERE project=? AND feature=?")
          .get(r.p, r.feature).cost >=
          limits.maxUSD * 0.95
      )
        f.exhausted = "费用预算耗尽";
      write(db, r.p, f);
    }
  });
}
export function snapshotGovernance(db, project, linked) {
  const p = project.id;
  const local = db
    .prepare("SELECT json FROM flows3 WHERE project=? ORDER BY rowid DESC")
    .all(p)
    .map((row) => JSON.parse(row.json));
  let shared = [],
    limits,
    warning;
  try {
    limits = configFor(db, p, linked ? project.path : null);
    if (linked) shared = bridge.readSharedFlows(project.path);
  } catch {
    warning = "共享治理资料无法读取，请检查协议";
    limits = configFor(db, p, null);
  }
  const usage = db
    .prepare(
      `SELECT feature,role,account,provider,model,SUM(tokens) tokens,MAX(estimated) estimated,CASE WHEN COUNT(cost)=COUNT(*) THEN SUM(cost) END cost,COUNT(*) calls FROM ledger3 WHERE project=? GROUP BY feature,role,account,provider,model`,
    )
    .all(p)
    .map((x) => ({ ...x, estimated: !!x.estimated }));
  return {
    ...limits,
    warning,
    usage,
    flows: local.concat(shared.filter((f) => !local.some((l) => l.id === f.id))),
  };
}
export function syncFlow(db, p, id) {
  const link = bridge.boundProject(db, p);
  const f = readFlow(db, p, id);
  if (link && f) {
    try {
      bridge.shareFlow(link.path, f, link.expectedProject);
    } catch {
      write(db, p, { ...f, syncError: "共享检查点写入失败，保留本机记录" });
    }
  }
}
