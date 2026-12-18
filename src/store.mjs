import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { ID, STATUSES, later, optionalEffort, projectId as identify, sensitive } from "./util.mjs";
import { connect, readOnly, tx } from "./db.mjs";
import { binding, boundProject, editProject, initialize, publish, readBridge, readDocument } from "./bridge.mjs";
import { accountStatus, addAccount, assertAccount, listAccounts, loginAccount } from "./accounts.mjs";
import { catalog, defaultAgents, resolveRoute, routingKey } from "./catalog.mjs";
import { accept, readFlow, recordPreview, saveGovernance, snapshotGovernance, syncFlow, validateCompletion } from "./flow.mjs";
import { attachRequirements, cancelFeature, enqueue, kick, kickFailed, policyFor, recover, removeTasks, validatePolicy, workflowDecision } from "./queue.mjs";
import { sweepRuns, verifyWorkspace } from "./workspace.mjs";
import { preferences, savePreferences } from "./contracts.mjs";
import { cleanupPreview, deliveryKey, openPreview, probePreview } from "./preview.mjs";
import { chatFor, clearChat, codeAccess, finishChat, kickChat, noteRequirement, recoverProgress, sendChat, setCodeAccess } from "./chat.mjs";
import { advise, check as checkSetup, cloneRepo, inspectFolder, listRepos, runStep } from "./setup.mjs";

const need = (ok, message) => { if (!ok) throw new Error(message); };
function field(value, max, required = true) {
  if (!required && value == null) return "";
  need(typeof value === "string" && value.length <= max && (!required || value.trim()), "请检查必填项和输入长度");
  return value.trim();
}
const directory = (path) => { const real = realpathSync(path); need(statSync(real).isDirectory()); return real; };
function addProject(db, { name, path, projectId, template = "default" }) {
  need(["default", "empty", "copy"].includes(template), "未知模板");
  try {
    need(isAbsolute(path));
    path = directory(path);
  } catch {
    throw new Error("请提供可访问的绝对目录路径");
  }
  const id = identify(path), q = (sql) => db.prepare(sql);
  need(!q("SELECT 1 FROM projects WHERE id=?").get(id), "项目目录已注册");
  let roles = template === "empty" ? [] : defaultAgents;
  if (template === "copy") {
    const origin = q("SELECT agents FROM projects WHERE id=?").get(field(projectId, 20));
    need(origin, "来源项目不存在");
    roles = JSON.parse(origin.agents);
  }
  const meta = initialize(path, name, roles);
  if (!meta.created) roles = meta.roles.map((r) => ({ ...(defaultAgents.find((a) => a.id === r.id) ?? { provider: "", model: "" }), ...r }));
  q("INSERT INTO projectLinks VALUES(?,?)").run(id, meta.id);
  q("INSERT INTO projects VALUES(?,?,?,?)").run(id, field(meta.name, 120), path, JSON.stringify(roles));
  return id;
}
const projectEdits = new Set(["addProject", "updateProject", "saveAgent", "saveGovernance", "saveWorkflow", "saveAutomation", "setCodeAccess", "submitRequirement", "addTask", "updateTask", "removeTask", "removeTasks"]);
let ready = false;
function open() {
  const db = connect(), sample = process.env.AGENT_DESK_SAMPLE_ROOT;
  if (!ready && sample) tx(() => {
    let root;
    try { root = directory(sample); } catch {}
    if (root && !db.prepare("SELECT 1 FROM projects LIMIT 1").get()) addProject(db, { name: "Sample", path: root });
  });
  ready = true;
  return db;
}

function collect(db, p, pendingOnly, tickets = []) {
  const tasks = new Map(), local = new Map(), key = (id, at) => JSON.stringify([id, at]);
  const rows = db.prepare("SELECT data FROM changes WHERE project=? ORDER BY rowid").all(p).map(({ data }) => {
    const row = JSON.parse(data);
    row.manual = row.source === "manual" || row.kind === "manual";
    local.set(key(row.id, row.at), row);
    return row;
  });
  for (const t of tickets) for (const e of t.events) {
    const copy = local.get(key(t.id, e.at));
    if (!copy) rows.push({ ...e, description: t.description });
    // A shared edit can have the same timestamp as its local mirror. Preserve an
    // explicit clear and keep one history entry. Missing fields carry no change.
    else if (e.priority !== undefined) copy.priority = e.priority;
  }
  const priorityAt = new Map();
  for (const row of rows) {
    const task = tasks.get(row.id) ?? tasks.set(row.id, { id: row.id, events: [], description: "", priority: "" }).get(row.id);
    if (row.priority !== undefined && row.at >= (priorityAt.get(row.id) ?? "")) {
      task.priority = row.priority;
      priorityAt.set(row.id, row.at);
    }
    if (row.description) task.description = row.description;
    if (!pendingOnly) task.events.push(row);
    else if (!task.updatedAt || row.at >= task.updatedAt) Object.assign(task, { title: row.title, status: row.status, agentId: row.agentId, updatedAt: row.at });
  }
  const sorted = () => [...tasks.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (pendingOnly) return sorted();
  for (const task of tasks.values()) {
    task.events.sort((a, b) => a.at.localeCompare(b.at));
    task.createdAt = task.events[0].at;
    task.events = task.events.map(({ id, title, agentId, source, description, provider, manual, ...event }) => {
      if (task.agentId !== agentId || (provider && provider !== task.provider)) {
        delete task.model;
        delete task.provider;
      }
      Object.assign(task, { title, agentId, source, updatedAt: event.at, status: event.status });
      if (description) task.description = description;
      if (!manual && provider) task.provider = provider;
      if (manual) delete event.model;
      else if (event.model) task.model = event.model;
      return { title, ...event, agentId, source: manual ? "manual" : source, provider: manual ? undefined : provider };
    });
  }
  attachRequirements(db, p, tasks);
  for (const t of tickets) {
    const task = tasks.get(t.id);
    if (!task) continue;
    task.shared = true;
    task.ticketVersion = t.version;
    task.description ||= t.description;
    if (t.kind === "requirement") Object.assign(task, { isRequirement: true, children: task.children ?? [] });
    if (t.parentId) {
      const parent = tasks.get((task.parentId = t.parentId));
      if (parent && !(parent.children ??= []).includes(t.id)) parent.children.push(t.id);
    }
  }
  return sorted();
}
// macOS shows a folder-access prompt each time a blocked folder is touched; after a refusal, wait before trying again.
const denied = new Map(), DENIED_RETRY = 60000;
const blocked = (e) => ["EPERM", "EACCES"].includes(e?.code);
const deniedWarning = (path) => `没有访问项目文件夹的权限：${path}。请在“系统设置 → 隐私与安全性 → 文件和文件夹”中允许 AgentDesk，或把项目移出“文稿/桌面/下载”，约 1 分钟后自动重试`;
function guarded(path, read) {
  if (denied.get(path) > Date.now()) { const e = Error(deniedWarning(path)); e.code = "EPERM"; throw e; }
  try {
    const result = read();
    denied.delete(path);
    return result;
  } catch (e) {
    if (blocked(e)) denied.set(path, Date.now() + DENIED_RETRY);
    throw e;
  }
}
export function tasksFor(db, { id }) {
  let tickets;
  try {
    const path = db.prepare("SELECT path FROM projects WHERE id=?").get(id)?.path;
    const link = path && guarded(path, () => boundProject(db, id));
    if (link) tickets = guarded(link.path, () => readBridge(link.path, { ticketsOnly: true })).tickets;
  } catch {}
  return collect(db, id, false, tickets);
}

function execute(db, action, payload, dispatch) {
  const q = (sql) => db.prepare(sql);
  let { projectId: p } = payload, bridge, tickets = [], link;
  if (action === "addProject") p = addProject(db, payload);
  const hasEdits = q("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projectEdits'").get();
  const projects = hasEdits
    ? q("SELECT p.id,p.name,p.path,e.editedAt FROM projects p LEFT JOIN projectEdits e ON e.project=p.id ORDER BY p.rowid").all()
    : q("SELECT id,name,path FROM projects ORDER BY rowid").all();
  if (action === "snapshot" && (p ??= projects[0]?.id) == null) return { projects, project: null, tasks: [], chat: [], codeAccess: false };
  const selected = projects.find((x) => x.id === p);
  need(selected, "项目不存在");
  const agents = JSON.parse(q("SELECT agents FROM projects WHERE id=?").get(p).agents);
  if (action === "connectBridge" && !binding(db, p)) q("INSERT INTO projectLinks VALUES(?,?)").run(p, initialize(selected.path, selected.name, agents).id);
  if (action === "readDocument") {
    const bound = boundProject(db, p);
    need(bound, "项目未连接");
    return readDocument(bound.path, payload.path, payload.linked === true);
  }
  const refresh = () => {
    if ((link = guarded(selected.path, () => boundProject(db, p)))) {
      ({ bridge, tickets } = guarded(link.path, () => readBridge(link.path, { ticketsOnly: action === "pending" })));
      selected.name = bridge.name;
    }
  };
  try {
    refresh();
  } catch (e) {
    if (action !== "snapshot") throw blocked(e) ? Error(deniedWarning(selected.path)) : e;
    if (blocked(e)) bridge = { warning: deniedWarning(selected.path), documents: [], roles: [] };
    else bridge = { warning: "项目资料暂不可用，请检查清单、权限、路径或 Git 冲突", documents: [], roles: [] };
  }
  let tasks = collect(db, p, action === "pending", tickets);
  const saveRow = (row, old) => {
    if (!link) return q("INSERT INTO changes VALUES(?,?,?)").run(p, row.id, JSON.stringify(row));
    need(!old?.shared || !(old.isRequirement || old.parentId) || old.localExecution, "别处执行的需求只读，请由执行者验收");
    publish(link.path, row, { expectedProject: link.expectedProject, expectedAt: old?.updatedAt,
      expectedTicket: old?.ticketVersion ?? null, history: old?.events ?? [] });
  };
  switch (action) {
    case "pending":
      return tasks.filter((t) => t.status === "todo").map(({ id, title, description, agentId, updatedAt }) => ({ id, title, description, agentId, updatedAt }));
    case "connectBridge": case "snapshot": case "addProject": break;
    case "saveGovernance": saveGovernance(db, p, payload.config); break;
    case "saveWorkflow": savePreferences(db, p, payload); break;
    case "workflowDecision": {
      const f = readFlow(db, p, payload.taskId);
      if (f?.v7?.state === "trial") dispatch.cleanup = { id: f.id, candidate: f.v7.candidate };
      dispatch.id = workflowDecision(db, p, payload);
      break;
    }
    case "cancelFeature": cancelFeature(db, p, payload.taskId); break;
    case "sendChat": dispatch.chat = sendChat(db, selected, payload); break;
    case "clearChat": clearChat(db, p); break;
    case "removeTask": case "removeTasks": {
      const batch = action === "removeTasks";
      const rows = batch ? payload.rows : [{ id: payload.id }];
      if (Array.isArray(rows)) dispatch.cleanups = rows.flatMap(row => {
        const f = typeof row?.id === "string" && readFlow(db, p, row.id);
        return f?.v7?.candidate ? [{ id: f.id, candidate: f.v7.candidate }] : [];
      });
      const result = removeTasks(db, p, rows, tasks, link, batch);
      dispatch.files = result.files;
      dispatch.removed = result.ids;
      break;
    }
    case "setCodeAccess": setCodeAccess(db, p, payload.on); break;
    case "updateProject":
      selected.name = field(payload.name, 120);
      if (link) editProject(link.path, { name: selected.name });
      q("UPDATE projects SET name=? WHERE id=?").run(selected.name, p);
      break;
    case "saveAutomation": {
      const policy = validatePolicy(payload.automation, payload.confirmed);
      need(!policy.image || policy.image.startsWith("agentdesk-test/" + p + ":"), "测试镜像不属于本项目，请用「辅助配置」重建");
      q("INSERT OR REPLACE INTO automation VALUES(?,?)").run(p, JSON.stringify(policy));
      break;
    }
    case "saveAgent": {
      const a = payload.agent || {};
      need(typeof a.id === "string" && !sensitive.test(a.id) && ID.test(a.id), "成员 ID 格式无效");
      const agent = { id: field(a.id, 128), name: field(a.name, 120), model: field(a.model, 256), ...(optionalEffort(a.effort) && { effort: a.effort }),
        provider: field(a.provider, 128), description: field(a.description, 8000, false) };
      if (a.account !== undefined && a.account !== "default") {
        assertAccount(a.account, catalog.find((m) => m.provider === agent.provider)?.cli);
        agent.account = a.account;
      }
      const index = agents.findIndex((x) => x.id === agent.id), old = agents[index];
      if (payload.syncDispatch) {
        resolveRoute(agent);
        need(payload.expectedRoute === (old ? routingKey(old) : null), "派工设置已更新，请重新打开成员设置");
      } else need(old?.dispatchVersion !== 1 || routingKey(agent) === routingKey(old), "请通过派工设置修改已接入的成员");
      if (payload.syncDispatch || old?.dispatchVersion === 1) agent.dispatchVersion = 1;
      if (link && (!old || agent.name !== old.name || agent.description !== old.description)) editProject(link.path, { role: agent });
      agents[old ? index : agents.length] = agent;
      q("UPDATE projects SET agents=? WHERE id=?").run(JSON.stringify(agents), p);
      break;
    }
    case "submitRequirement": case "retryRequirement":
      dispatch.id = enqueue(db, selected, tasks, payload, action === "retryRequirement");
      if (dispatch.id && action === "submitRequirement" && payload.chat === true) noteRequirement(db, p, dispatch.id, payload.title.trim());
      break;
    case "addTask": case "updateTask": {
      const old = action === "updateTask" ? tasks.find((t) => t.id === payload.taskId) : undefined, req = old?.isRequirement;
      need(old || action === "addTask", "任务不存在");
      need(!old || payload.expectedAt === undefined || old.updatedAt === payload.expectedAt, "任务已更新，请刷新后重试");
      need(!old || payload.expectedTicket === undefined || (old.ticketVersion ?? null) === payload.expectedTicket, "任务已更新，请刷新后重试");
      const agentId = old && payload.agentId == null ? old.agentId : field(payload.agentId, 128), status = old ? payload.status : "todo";
      need(agents.some((a) => a.id === agentId) || agentId === old?.agentId, "成员不存在");
      need(STATUSES.includes(status), "未知状态");
      const { priority } = payload;
      need(priority === undefined || ["", "P0", "P1", "P2", "P3"].includes(priority), "未知优先级");
      if (req || old?.parentId) {
        need(priority === undefined || priority === old.priority, "自动任务不能修改优先级");
        const root = req ? old : tasks.find((t) => t.id === old.parentId);
        need(root?.status !== "running" && old.status === "review" && status === "done" && agentId === old.agentId && payload.expectedAt === old.updatedAt,
          "自动任务只能验收待审核的交付");
      }
      const row = { id: old?.id ?? randomUUID(), title: old?.title ?? field(payload.title, 512), source: old?.source ?? "manual", agentId, status,
        at: later(old?.updatedAt), description: old?.description ?? field(payload.description, 16000, false),
        message: old ? field(payload.message, 16000, false) : "创建任务", kind: "manual",
        ...(priority !== undefined && { priority }) };
      if (req) {
        const f = readFlow(db, p, old.id);
        if (f?.v7) {
          validateTrial(db, p, f, payload);
          need(dispatch.checked === f.v7.candidate.id, "验收版尚未通过就绪检查");
          dispatch.cleanup = { id: old.id, candidate: f.v7.candidate };
        }
        if (f?.level >= 2) {
          need(f.codeVersion && f.requiredGates?.length && f.bugs.every((b) => b.status === "VERIFIED"), "缺少验证证据或仍有阻塞项");
          validateCompletion(f, f.requiredGates, f.codeVersion);
          if (f.level < 4 || f.v7) verifyWorkspace(f);
        }
        accept(db, p, old.id);
      }
      saveRow(row, old);
      if (req) {
        syncFlow(db, p, old.id);
        for (const c of tasks.filter((t) => t.parentId === old.id && t.status === "review"))
          saveRow({ ...row, id: c.id, title: c.title, agentId: c.agentId, description: c.description, at: later(c.updatedAt, Date.parse(row.at)) }, c);
      }
      break;
    }
    default:
      throw new Error("未知操作");
  }
  if (action !== "snapshot") {
    refresh();
    tasks = collect(db, p, false, tickets);
    need(!dispatch.removed || !tasks.some(t => dispatch.removed.has(t.id) || dispatch.removed.has(t.parentId)), "移除失败，请刷新后重试");
  }
  if (projectEdits.has(action) && (action !== "submitRequirement" || dispatch.id)) {
    if (!hasEdits) q("CREATE TABLE IF NOT EXISTS projectEdits (project TEXT PRIMARY KEY, editedAt INTEGER NOT NULL)").run();
    const latest = q("SELECT MAX(editedAt) AS at FROM projectEdits").get().at;
    selected.editedAt = Math.max(Date.now(), (latest ?? 0) + 1);
    q("INSERT INTO projectEdits(project,editedAt) VALUES(?,?) ON CONFLICT(project) DO UPDATE SET editedAt=excluded.editedAt").run(p, selected.editedAt);
  }
  return { projects, project: { ...selected, agents, bridge, workflow: preferences(db, p), governance: snapshotGovernance(db, selected, !!link), automation: policyFor(db, p) },
    tasks, chat: chatFor(db, p), codeAccess: codeAccess(db, p) };
}

function setup({ level, projectId }, run) {
  need(Number.isInteger(level) && level >= 1 && level <= 5, "请选择 L1 到 L5");
  const project = open().prepare("SELECT id,name,path FROM projects WHERE id=?").get(field(projectId, 20));
  need(project && identify(project.path) === project.id, "项目路径已改变，请检查项目设置");
  return run(project, level);
}
const direct = {
  inspectFolder: (p) => inspectFolder(p.path), listRepos: () => listRepos(), accountStatus: () => accountStatus(), listAccounts: () => listAccounts(),
  addAccount: (p) => addAccount({ provider: p.provider, label: p.label }), loginAccount: (p) => loginAccount(p.account, p.provider),
  setupCheck: (p) => setup(p, checkSetup),
  setupAdvise: (p) => setup(p, (project, level) => {
    const goal = p.goal === undefined || p.goal === "" ? "" : field(p.goal, 300);
    need(!sensitive.test(goal), "请移除描述中的敏感信息");
    return advise(project, level, goal);
  }),
  setupRun: (p) => setup(p, (project, level) => {
    need(typeof p.step === "string" && /^[a-z]{2,20}$/.test(p.step), "找不到这一步");
    return runStep(project, level, p.step);
  }),
};
function validateTrial(db, p, f, payload) {
  const v = f?.v7, policy = policyFor(db, p);
  need(v?.state === "trial" && f.phase === "AWAITING_ACCEPTANCE" && v.candidate?.id === payload.candidateId &&
    v.verified === payload.candidateId && !v.pending && v.issues.every(i => i.status !== "fix") &&
    f.gates.every(g => g.version === v.verified), "该候选版本已失效");
  need(!policy.paused && policy.revision === v.revision && deliveryKey(preferences(db, p)) === deliveryKey(v.settings), "授权已变更，原验收入口失效");
  boundProject(db, p);
  validateCompletion(f, f.requiredGates, f.codeVersion);
}
// Both public clients use v7 even when connecting from an older tab. The
// explicit v3 selector is reserved for local compatibility/replay callers.
export function applyClient(action, payload = {}, hooks) {
  return apply(action, action === "submitRequirement" ? { ...payload, workflowVersion: 7 } : payload, hooks);
}
export async function apply(action, payload = {}, { kick: startWorker = kick, chat = kickChat } = {}) {
  if (Object.hasOwn(direct, action)) return direct[action](payload);
  if (action === "cloneProject") {
    const path = await cloneRepo(payload);
    try {
      return await apply("addProject", { path, name: payload.name, template: payload.template, projectId: payload.projectId });
    } catch (error) {
      await rm(path, { recursive: true, force: true });
      throw error;
    }
  }
  // removeTask takes { project, id } and runs in the IMMEDIATE transaction below. It never uses rm.
  // In a project linked to .agentdesk/ it also stages the task's own ticket and checkpoint files: they are deleted after the
  // commit and put back if the transaction fails. No other file on disk is touched.
  if (action === "removeTask") payload = { id: payload.id, projectId: field(payload.project, 20) };
  if (action === "removeTasks") need(payload.confirmed === true && payload.projectId, "请确认批量删除");
  if (action === "pending" || action === "projectContext") {
    field(payload.projectId, 20);
    try {
      return readOnly((db) => execute(db, action === "projectContext" ? "snapshot" : action, payload));
    } catch (e) {
      throw e.code === "ENOENT" ? new Error("无法只读打开数据库，请先在 AgentDesk 初始化项目") : e;
    }
  }
  open();
  const dispatch = {};
  if (action === "openPreview" || (action === "updateTask" && payload.status === "done")) {
    const { projectId: project, taskId } = payload;
    const f = typeof project === "string" && typeof taskId === "string" && tx(db => readFlow(db, project, taskId), "READ");
    if (f?.v7 || action === "openPreview") {
      tx(db => validateTrial(db, project, f, payload), "READ");
      verifyWorkspace(f);
      const c = await probePreview(f, project, action === "openPreview");
      if (action === "openPreview") {
        tx(db => {
          const fresh = readFlow(db, project, taskId);
          validateTrial(db, project, fresh, payload);
          need(fresh.updatedAt === f.updatedAt, "验收入口已变更，请刷新");
          recordPreview(db, project, fresh, c);
        });
        return openPreview(f, payload.platform);
      }
      dispatch.checked = c.id;
    }
  }
  let result;
  try {
    result = tx((db) => execute(db, action, payload, dispatch), action === "snapshot" ? "READ" : "IMMEDIATE");
  } catch (error) {
    dispatch.files?.rollback();
    throw error;
  }
  // Files staged by removeTask are deleted only now that the database has committed.
  dispatch.files?.commit();
  for (const item of dispatch.cleanups ?? (dispatch.cleanup ? [dispatch.cleanup] : []))
    await cleanupPreview(item.id, item.candidate).catch(() => {});
  const p = result.project?.id;
  try {
    if (dispatch.chat) chat(p, dispatch.chat);
    if (dispatch.id) startWorker(p, dispatch.id);
  } catch {
    if (dispatch.chat) finishChat(p, dispatch.chat, { error: "无法启动对话进程，请检查安装后重试" });
    else kickFailed(p, dispatch.id);
    return apply("snapshot", { projectId: p });
  }
  return result;
}
export function background() {
  const db = open(), rows = db.prepare("SELECT state,result FROM requirements").all();
  tx(recoverProgress);
  sweepRuns(rows.map((r) => r.result).concat(db.prepare("SELECT json FROM flows3").all().map((r) => JSON.parse(r.json).workspace).filter(Boolean)),
    rows.some((r) => r.state === "running")).catch(() => {});
  const resume = () => {
    try {
      for (const { projectId, id } of recover()) kick(projectId, id);
    } catch {
      console.error("暂时无法检查派工队列");
    }
  };
  resume();
  setInterval(resume, 30000).unref();
}
