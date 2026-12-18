import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ID, UUID, check, clean, detach, digest, eventTitle, optionalEffort, projectId as identify, safePath, sensitive, within } from "./util.mjs";
import { tx } from "./db.mjs";
import { boundProject, publish, stageRemoval } from "./bridge.mjs";
import { activate, checkpoint, decidePlan, planFeature, readFlow, resumeTask, syncFlow } from "./flow.mjs";
import { routesFor } from "./llm.mjs";
import { installedManifest, sourceManifest } from "./build-source.mjs";

const must = (ok, message) => { if (!ok) throw new Error(message); };
const policyDefaults = { level: 0, paused: false, paths: [], files: [], test: "", base: "main", repo: "", workflow: "", verifyUrl: "",
  image: "" };
export function validatePolicy(data, confirmed) {
  const level = data?.level;
  check(Number.isInteger(level) && level >= 0 && level <= 5 && typeof data.paused === "boolean");
  const p = { ...policyDefaults, level, paused: data.paused };
  for (const k of ["test", "base", "repo", "workflow", "verifyUrl", "image"]) {
    p[k] = data[k] ?? policyDefaults[k];
    check(typeof p[k] === "string" && p[k].length <= 256 && !sensitive.test(p[k]));
  }
  for (const k of ["paths", "files"]) {
    const values = data[k] ?? [];
    check(Array.isArray(values) && values.length <= 25);
    p[k] = [...new Set(values.map((f) => (typeof f === "string" ? f.replace(/\/$/, "") : f)))];
    check(p[k].every(safePath), "仅允许安全的相对路径，排除隐藏文件、凭据和依赖配置");
  }
  check(!p.image || /^agentdesk-test\/[a-f0-9]{20}:[a-f0-9]{12}$/.test(p.image), "测试镜像无效，请用「辅助配置」重新构建");
  if (level && !p.paused) {
    check(confirmed === true, "请先确认本次授权");
    check(p.files.length && p.files.every((f) => within(f, p.paths)), "请列出授权目录内的上下文文件");
    if (level >= 3) check(/^[a-zA-Z0-9_][\w.:-]{0,70}$/.test(p.test), "请填写单个 npm 脚本名");
    if (level >= 4) check(/^[\w-]+\/[\w-][\w.-]*$/.test(p.repo) && /^[\w-][\w./-]*$/.test(p.base) && !p.base.includes("..") &&
      !/prod|\bprd\b/i.test(p.base), "请核对 GitHub 仓库与目标分支");
    const u = level === 5 && URL.parse(p.verifyUrl);
    if (level === 5) check(p.base === "main" && /^[\w-]+[\w.-]*\.ya?ml$/.test(p.workflow) && u?.protocol === "https:" && !u.username &&
      !u.password && !u.search && !u.hash && u.hostname.includes(".") && !/prod|\bprd\b|localhost/i.test(p.workflow + u.href),
      "L5 只支持 main 上的预发布工作流与公开 HTTPS 验证地址");
  }
  return { ...p, revision: randomUUID() };
}
export function policyFor(db, id) {
  const row = db.prepare("SELECT policy FROM automation WHERE project=?").get(id);
  return row ? JSON.parse(row.policy) : { ...policyDefaults };
}
const get = (db, p, id) => db.prepare("SELECT * FROM requirements WHERE project=? AND id=?").get(p, id);
const update = (db, p, id, set, ...values) => db.prepare(`UPDATE requirements SET ${set} WHERE project=? AND id=?`).run(...values, p, id);
const permitOf = (db, p, id) => db.prepare("SELECT * FROM permits WHERE project=? AND id=?").get(p, id);
function authorize(db, project, id, implement, routes, retry) {
  const prev = permitOf(db, project, id), policy = policyFor(db, project);
  if (retry && prev?.revision) {
    const f = readFlow(db, project, id);
    check(!prev.started || (f?.phase === "CREATED" && f.workspace != null && f.sha == null && !f.shipping),
      "已进入仓库执行，请核对历程后按需新建需求，避免重复推送");
    check(policy.revision === prev.revision, "授权已变更，请按当前设置提交新需求");
    implement = true;
  }
  if (implement) {
    check(policy.level > 0 && !policy.paused && policy.revision, "项目自动化未启用");
    const flow = readFlow(db, project, id);
    const developer = flow?.v7 && flow.size === "refactor" ? "refactor" : "fullstack";
    if (policy.level >= 2) check(routes[developer]?.provider && routes.review?.provider, "请先配置开发与独立审查成员");
    if (policy.level >= 3 || flow?.v7) check(routes.tester?.provider, "请先配置独立测试成员");
    if (flow?.v7?.design) check(routes.ux?.provider, "请先配置专项设计成员");
  }
  const accounts = Object.entries(routes).filter(([, r]) => r.provider && !r.error).map(([role, r]) => [role, r.account ?? "default"]);
  db.prepare("INSERT OR REPLACE INTO permits(project,id,revision,accounts) VALUES(?,?,?,?)")
    .run(project, id, implement ? policy.revision : null, JSON.stringify(Object.fromEntries(accounts)));
}

const leaseMs = 120000;
const publicMessage = { running: "处理中", blocked: "需要确认", review: "等待验收", failed: "执行未完成", done: "已验收" };
function record(db, row, message, after, metadata) {
  const at = new Date(Math.max(Date.now(), Date.parse(row.updated) + 1 || 0, Date.parse(after) + 1 || 0)).toISOString();
  update(db, row.project, row.id, "updated=?", at);
  const event = { id: row.id, title: row.title, agentId: row.agentId, source: "queue", kind: "requirement", at,
    status: row.state === "queued" ? "running" : row.state, message, description: row.updated ? undefined : row.description, ...metadata };
  const link = boundProject(db, row.project);
  if (link) publish(link.path, { ...event, message: publicMessage[event.status], description: "" },
    { expectedProject: link.expectedProject, kind: row.parent ? "subtask" : "requirement", parentId: row.parent ?? undefined });
  db.prepare("INSERT INTO changes VALUES(?,?,?)").run(row.project, row.id, JSON.stringify(event));
}
function insert(db, p, id, parent, agentId, title, description, state) {
  db.prepare("INSERT INTO requirements(project,id,parent,agentId,title,description,state) VALUES(?,?,?,?,?,?,?)")
    .run(p, id, parent, agentId, title, description, state);
  return get(db, p, id);
}

export function enqueue(db, project, tasks, payload, retry) {
  const id = retry ? payload.taskId : payload.id;
  must(typeof id === "string" && UUID.test(id), "无效需求 ID");
  const p = project.id, task = tasks.find((t) => t.id === id), row = get(db, p, id);
  let title, description, message;
  if (retry) {
    must(row && !row.parent && ["failed", "blocked"].includes(row.state) && task?.status === row.state && task.updatedAt === payload.expectedAt,
      "需求已更新或无法重试，请刷新");
    message = clean(payload.message ?? "", 2000);
  } else {
    title = eventTitle(clean(payload.title, 100));
    description = clean(payload.description ?? "", 4000);
    if (row && !row.parent && row.title === title && row.description === description) return;
    must(!row && !task, "需求 ID 已被使用");
  }
  must(identify(project.path) === p, "项目路径已改变");
  const routes = routesFor(project.path), usable = Object.entries(routes).filter(([, r]) => !r.error);
  must(routes.tl?.provider, "请先配置技术负责人的派工模型");
  if (retry) resumeTask(db, project, id, payload.review, message, payload.lookupGrant, payload.shareClosing);
  else planFeature(db, project, id, title, payload.size, payload.implement === true ? policyFor(db, p).level : 0,
    payload.workflowVersion === 3 ? 3 : 7, payload.design);
  authorize(db, p, id, payload.implement === true && !retry, routes, retry);
  if (retry) {
    // Human evidence is versioned separately, never promoted to a new requirement.
    const messages = JSON.parse(row.messages).concat(payload.review ? [] : message || []);
    update(db, p, id, "state='queued',messages=?", JSON.stringify(messages));
    record(db, { ...row, state: "queued" }, payload.review ? "人工复核 · " + message : message ? "补充后重试 · " + message : "重新提交", task.updatedAt);
  } else record(db, insert(db, p, id, null, "tl", title, description, "queued"), "已提交，等待技术负责人接单");
  const providers = Object.fromEntries(usable.map(([role, r]) => [role, r.provider]));
  update(db, p, id, "providers=?", JSON.stringify(providers));
  return id;
}
export const recoveryKey = (current, build, extra) => digest(JSON.stringify([build ?? current, extra]));
export function workflowDecision(db, p, payload) {
  const { taskId: id, decision, expectedAt, candidateId, planRevision } = payload;
  const row = get(db, p, id), f = readFlow(db, p, id), v = f?.v7, policy = policyFor(db, p);
  const resume = decision === "resume";
  must(v && !row?.parent && row?.updated === expectedAt && !row.token && (resume || decision==="audit" ? ["failed", "blocked"] : ["blocked", "review"]).includes(row.state) &&
    v.planRevision === planRevision && v.candidate?.id === candidateId, "方案或版本已更新，请重新打开");
  must(!policy.paused && policy.revision === v.revision && policy.level === f.level, "自动化授权已失效");
  const message = clean(payload.message ?? "", 1800);
  if(decision==="audit") must(!message && !payload.installedBuild && payload.tree===f.codeVersion && payload.contract===v.tickets.at(-1)?.contract,
    "核查只允许在原候选和冻结用例上执行");
  let recovery;
  if (resume) {
    const project = boundProject(db, p), path = project?.path;
    must(path && identify(path) === p, "项目路径已改变");
    const build = payload.installedBuild;
    if (build !== undefined) {
      must(typeof build === "string" && build === installedManifest(path)?.hash && sourceManifest(path).hash === build,
        "当前源码和已安装版本不一致，请先构建并部署");
    }
    const extra = [...new Set(message.split(/\s+/).filter(Boolean))].sort();
    must((build || extra.length) && extra.length <= 8 && extra.every(s => {
      const [, file, a, b] = /^([^:]+):(\d{1,6})-(\d{1,6})$/.exec(s) ?? [];
      return file && within(file, policy.paths) && +a > 0 && +b >= +a && +b - +a < 300;
    }), "请提供授权文件和行号，例如 src/app.js:10-40");
    recovery = { extra, build, key: recoveryKey(v.localBuild,build,extra) };
  }
  decidePlan(db, p, f, decision, message, recovery);
  update(db, p, id, "state='queued',result=''");
  record(db, { ...row, state: "queued" }, { confirm: "已确认方案", refine: "已补充需求", reject: "用户拒收，重新分流",
    audit:"核查原候选的测试有效性，保留封存结果和预算", prepare: "已提交环境恢复证据", resume: recovery?.build ? "使用已安装版本恢复，仅本机交付" : "已补充源码范围，沿用原有额度" }[decision]);
  return id;
}
const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
export const kick = (p, id) => detach(worker, [p, id], () => kickFailed(p, id));
export function kickFailed(p, id) {
  tx((db) => {
    const row = get(db, p, id);
    if (row?.state === "queued") close(db, row, "failed", "无法启动派工，请检查安装后重试");
  });
}
const executing = row => row && (["queued", "running"].includes(row.state) || row.token != null);
export function attachRequirements(db, p, tasks) {
  const rows = db.prepare("SELECT r.id,parent,state,result,started,r.token FROM requirements r LEFT JOIN permits USING(project,id) WHERE project=? ORDER BY r.rowid");
  for (const row of rows.iterate(p)) {
    const task = tasks.get(row.id), live = executing(row);
    if (!task) continue;
    task.localExecution = true;
    task.result = live ? "" : row.result;
    if (row.parent) {
      task.parentId = row.parent;
      tasks.get(row.parent)?.children.push(row.id);
    } else {
      const f = readFlow(db, p, row.id);
      task.isRequirement = true;
      if (f) task.status = f.phase === "COMPLETED" ? "done" : row.state;
      if (f?.v7 || f?.phase === "CANCELLED" || (row.started && (!f?.workspace || f.shipping || f.sha))) task.executed = true;
      task.children = [];
    }
    if (live) task.status = "running";
  }
}
export function claim(p, id) {
  const token = randomUUID();
  return tx((db) => {
    if (!db.prepare("UPDATE requirements SET state='running',token=?,deadline=? WHERE project=? AND id=? AND parent IS NULL AND state='queued'")
      .run(token, Date.now() + leaseMs, p, id).changes) return null;
    const row = get(db, p, id), permit = permitOf(db, p, id), policy = policyFor(db, p), revision = permit?.revision;
    if (revision && (policy.revision !== revision || policy.paused || !policy.level)) {
      end(db, row, "blocked", "授权已变更，请重新核对");
      return null;
    }
    record(db, row, "技术负责人已接单");
    const { path } = db.prepare("SELECT path FROM projects WHERE id=?").get(p);
    const v7 = !!readFlow(db, p, id)?.v7;
    return {
      v7,
      governance: activate(db, p, id, path, row.title, revision ? policy.level : 0), projectId: p, id, token, path,
      title: row.title, description: row.description, previousResult: row.result, providers: JSON.parse(row.providers),
      accounts: JSON.parse(permit?.accounts ?? "{}"), revision, messages: JSON.parse(row.messages),
      children: db.prepare("SELECT id,agentId,title,description AS brief,state AS status,result FROM requirements WHERE project=? AND parent=? ORDER BY rowid")
        .all(p, id),
    };
  });
}
export function heartbeat({ projectId, id, token }) {
  const now = Date.now();
  return tx((db) => !!db.prepare("UPDATE requirements SET deadline=? WHERE project=? AND id=? AND token=? AND deadline>?")
    .run(now + leaseMs, projectId, id, token, now).changes);
}
function owned(db, job) {
  const row = get(db, job.projectId, job.id);
  must(row && job.token && row.token === job.token && row.deadline > Date.now(), "任务执行权已失效");
  return row;
}
export function permission(job, start = false) {
  return tx((db) => {
    owned(db, job);
    boundProject(db, job.projectId);
    const policy = policyFor(db, job.projectId);
    check(job.revision && policy.revision === job.revision && policy.level > 0 && !policy.paused, "授权已变更或已暂停，已停止后续操作");
    if (start) check(db.prepare("UPDATE permits SET started=1 WHERE project=? AND id=? AND started=0").run(job.projectId, job.id).changes === 1,
      "已开始执行，请勿重复派工");
    return policy;
  });
}
export const progress = (job, message) => tx((db) => record(db, owned(db, job), clean(message, 4000)));
const meta = (v) => v === undefined || (typeof v === "string" && ID.test(v) && !sensitive.test(v));
const count = (v) => v === undefined || (Number.isSafeInteger(v) && v >= 0);
export function recordStage(job, stage) {
  tx((db) => {
    const root = owned(db, job), { id, agentId, status, provider, kind, model, tokens, durationMs } = stage;
    const row = id === root.id ? root : get(db, root.project, id);
    const featureStage = job.v7 && row === root && ID.test(agentId) && !sensitive.test(agentId);
    must(row && (row === root || row.parent === root.id) && row.state === "running" && (row.agentId === agentId || featureStage) && status === "running" &&
      ["OpenAI", "Anthropic", "Google"].includes(provider) && meta(model) && meta(kind) && count(tokens) && count(durationMs), "无效派工事件");
    record(db, row, clean(stage.message, 360), undefined, { provider, kind, model, tokens, durationMs, ...(featureStage && { workRole: agentId }),
      requestedEffort: optionalEffort(stage.requestedEffort), effort: optionalEffort(stage.effort) });
  });
}
export function startChildren(job, children) {
  tx((db) => {
    for (const spec of children) {
      const { agentId, title, brief, id: oldId } = spec, row = owned(db, job), id = oldId ?? randomUUID();
      must(typeof agentId === "string" && agentId !== "tl" && ID.test(agentId) && !sensitive.test(agentId), "无效成员");
      let child;
      if (oldId != null) {
        child = get(db, row.project, id);
        must(child?.parent === row.id && child.agentId === agentId && child.title === eventTitle(title) &&
          child.description === clean(brief, 6000) && ["blocked", "failed"].includes(child.state), "子任务不可重试");
        update(db, row.project, id, "state='running',result=''");
        child.state = "running";
      } else child = insert(db, row.project, id, row.id, agentId, eventTitle(title), clean(brief, 6000), "running");
      record(db, child, "技术负责人已派工");
      record(db, row, "派工给 " + agentId + " · " + child.title);
      spec.id = id;
    }
  });
}
function close(db, row, state, result) {
  must(["review", "failed", "blocked"].includes(state), "无效交付状态");
  result = clean(result, 24000);
  if (!row.parent) checkpoint(db, row.project, row.id, state, result);
  update(db, row.project, row.id, "state=?,token=NULL,deadline=NULL,result=?", state, result);
  record(db, { ...row, state }, row.parent && state === "review" ? "已提交交付内容" : result);
  if (!row.parent) syncFlow(db, row.project, row.id);
}
export function finishChild(job, id, status, result) {
  tx((db) => {
    owned(db, job);
    const child = get(db, job.projectId, id);
    must(child?.parent === job.id && child.state === "running", "子任务不可更新");
    close(db, child, status, result);
  });
}
function end(db, row, status, result) {
  const active = db.prepare("SELECT * FROM requirements WHERE project=? AND parent=? AND state='running'").all(row.project, row.id);
  must(!active.length || status !== "review", "仍有子任务执行中");
  for (const child of active) close(db, child, "failed", "执行中断，请核对后重试");
  // A resumed job can finish with no new call to an already verified child.
  // Restore that child's delivery only after the parent reaches its verified delivery stage.
  if (status === "review") {
    const f = readFlow(db, row.project, row.id);
    if (f?.phase === "DELIVERING" && f.verificationScope) {
      for (const gate of f.gates) {
        if (!gate.pass || gate.codeVersion !== f.codeVersion || !["implementation", "review", "tester"].includes(gate.name)) continue;
        const role = gate.name === "implementation" ? (f.size === "refactor" ? "refactor" : "fullstack") : gate.name;
        const child = db.prepare("SELECT * FROM requirements WHERE project=? AND parent=? AND agentId=? ORDER BY rowid DESC LIMIT 1")
          .get(row.project, row.id, role);
        if (child?.state === "failed" && child.description === f.requirements.at(-1).brief.trim())
          close(db, child, "review", "复用已验证交付 " + f.codeVersion + "\n" + gate.evidence);
      }
    }
  }
  close(db, row, status, result);
}
export const finish = (job, status, result) => tx((db) => end(db, owned(db, job), status, result));
export function recover() {
  return tx((db) => {
    for (const row of db.prepare("SELECT * FROM requirements WHERE state='running' AND deadline<=?").all(Date.now()))
      end(db, row, "failed", "执行中断，请核对已有交付后重试");
    return db.prepare("SELECT project AS projectId,id FROM requirements WHERE state='queued' ORDER BY rowid").all();
  });
}
export function cancelFeature(db, p, id) {
  const row = get(db, p, id), flow = readFlow(db, p, id);
  check(row && !row.parent && ["queued", "running"].includes(row.state) && flow && flow.phase !== "DELIVERING", "当前不能取消");
  end(db, row, "failed", "客户已取消");
  checkpoint(db, p, id, "cancelled", "客户已取消");
  syncFlow(db, p, id);
}
// Board removal is a hard delete. It runs inside apply's IMMEDIATE transaction, so the state check and the deletes happen
// together and a worker cannot claim the task in between. Any failure rolls back the whole removal.
// Rows tied to the task and deleted here, all scoped to (project,id): requirements (the task and its subtasks), permits, flows3,
// changes (task) and the chat cards that point at the requirement (chats.kind='requirement', ref = id).
// ledger3 is kept: each row is billed model usage with its own id, so cost history and the project budgets and limits built from
// it stay intact after a removal. Removing a task never lowers recorded spend.
// Other tables are per project (projects, projectLinks, automation, chatPrefs, limits3) or keyed by their own id (chat messages,
// ledger3 usage), so they hold no row to delete for a single task.
// In a project linked to .agentdesk/ the task's own files go as well (client decision): tickets/<id>.json of the task and its
// subtasks, and checkpoints/<id>.json. Otherwise the ticket would bring the task back on the next read. They are staged after the
// rows are deleted, removed once the transaction commits and put back if it rolls back (stageRemoval in bridge.mjs, apply in
// store.mjs). Project folders, workspaces and every other file, in .agentdesk/ or elsewhere, stay where they are.
// Read-only shared history (a requirement or subtask with a ticket, executed elsewhere, no local execution) is refused: the same
// rule keeps it from being edited here.
export const removeBlocked = "任务正在执行，请先停止后再移除";
export const removeReadOnly = "共享历史记录只读，无法移除：该需求在别处执行，本机没有执行记录";
// The batch is the complete list displayed for confirmation, including children.
// Validate all rows before staging a single reversible file operation.
export function removeTasks(db, p, rows, tasks, link, batch) {
  check(Array.isArray(rows) && rows.length, "请选择要删除的任务");
  const byId = new Map(tasks.map(t => [t.id, t])), ids = new Set(), stale = "任务或关联子任务已变化，请刷新后重新确认";
  const readOnly = t => t?.shared && (t.isRequirement || t.parentId) && !t.localExecution;
  for (const item of rows) {
    const id = item?.id;
    check(typeof id === "string" && ID.test(id) && !sensitive.test(id), "任务 ID 格式无效");
    check(!ids.has(id), "重复的任务 ID");
    const task = byId.get(id);
    if (batch) check(task && item.updatedAt === task.updatedAt && item.ticketVersion === (task.ticketVersion ?? null) &&
      item.parentId === (task.parentId ?? null), stale);
    else check(task || get(db, p, id) || db.prepare("SELECT 1 FROM changes WHERE project=? AND task=? LIMIT 1").get(p, id), "任务不存在");
    ids.add(id);
  }
  const requested = new Set(ids);
  const includeChild = id => {
    check(!batch || requested.has(id), stale);
    ids.add(id);
  };
  for (const t of tasks) if (requested.has(t.parentId)) includeChild(t.id);
  const children = db.prepare("SELECT id FROM requirements WHERE project=? AND parent=?");
  for (const id of requested) for (const child of children.iterate(p, id)) includeChild(child.id);
  for (const id of ids) {
    const t = byId.get(id), row = get(db, p, id), parent = row?.parent || t?.parentId;
    check(t?.status !== "running" && !executing(row) && !(parent && (executing(get(db, p, parent)) || byId.get(parent)?.status === "running")), removeBlocked);
    check(!readOnly(t), removeReadOnly);
  }
  for (const sql of ["DELETE FROM requirements WHERE project=? AND id=?", "DELETE FROM permits WHERE project=? AND id=?",
    "DELETE FROM flows3 WHERE project=? AND id=?", "DELETE FROM changes WHERE project=? AND task=?",
    "DELETE FROM chats WHERE project=? AND kind='requirement' AND ref=?"]) {
    const statement = db.prepare(sql);
    for (const id of ids) statement.run(p, id);
  }
  for (const id of ids) check(!get(db, p, id), "移除失败，请刷新后重试");
  const versions = new Map([...ids].map(id => [id, byId.get(id)?.ticketVersion ?? null]));
  return { ids, files: link && stageRemoval(link.path, ids, { expectedProject: link.expectedProject, versions }) };
}
