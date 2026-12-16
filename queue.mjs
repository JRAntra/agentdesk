import {
  planFeature,
  resumeTask,
  activate,
  checkpoint,
  syncFlow,
  readFlow,
} from "./governance.mjs";
import { boundProject, publish } from "./bridge.mjs";
import { authorize, policyFor, check } from "./policy.mjs";
import { randomUUID } from "node:crypto";
import { optionalEffort } from "./effort.mjs";
import { eventTitle, sensitive, projectId as identify } from "./events.mjs";
import { routesFor } from "./routes.mjs";
import { connect } from "./store.mjs";

const leaseMs = 120000;
export function initQueue(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS requirements(
    project TEXT, id TEXT, parent TEXT, agentId TEXT, title TEXT,
    description TEXT, providers TEXT, messages TEXT DEFAULT '[]', state TEXT, token TEXT,
    deadline INTEGER, result TEXT DEFAULT '', updated TEXT,
    PRIMARY KEY(project,id));
    CREATE TABLE IF NOT EXISTS automation(project TEXT PRIMARY KEY,policy TEXT);
    CREATE TABLE IF NOT EXISTS permits(project TEXT,id TEXT,revision TEXT,accounts TEXT,started INTEGER DEFAULT 0,PRIMARY KEY(project,id));
    CREATE INDEX IF NOT EXISTS requirements_parent ON requirements(project,parent);
    CREATE INDEX IF NOT EXISTS requirements_state ON requirements(state,deadline);`);
}

function write(fn) {
  const db = connect();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function clean(value, limit) {
  if (
    typeof value !== "string" ||
    value.length > limit ||
    sensitive.test(value) ||
    /[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\r\t]/g, ""))
  )
    throw new Error("请检查输入长度，并移除敏感信息或控制字符");
  return value.trim();
}

function get(db, projectId, id) {
  return db
    .prepare("SELECT * FROM requirements WHERE project=? AND id=?")
    .get(projectId, id);
}

function record(db, row, message, after, metadata) {
  const at = new Date(
    Math.max(
      Date.now(),
      row.updated ? Date.parse(row.updated) + 1 : 0,
      after ? Date.parse(after) + 1 : 0,
    ),
  ).toISOString();
  db.prepare("UPDATE requirements SET updated=? WHERE project=? AND id=?").run(
    at,
    row.project,
    row.id,
  );
  const event = {
    id: row.id,
    title: row.title,
    agentId: row.agentId,
    source: "queue",
    kind: "requirement",
    at,
    status: row.state === "queued" ? "running" : row.state,
    message,
    description: row.updated ? undefined : row.description,
    ...metadata,
  };
  const link = boundProject(db, row.project);
  if (link) {
    // Never copy raw prompts, patches, absolute paths, answers or account metadata.
    const state = event.status;
    const publicMessage = {
      running: "处理中",
      blocked: "需要确认",
      review: "等待验收",
      failed: "执行未完成",
      done: "已验收",
    }[state];
    publish(
      link.path,
      { ...event, message: publicMessage, description: "" },
      {
        expectedProject: link.expectedProject,
        kind: row.parent ? "subtask" : "requirement",
        parentId: row.parent ?? undefined,
      },
    );
  }
  db.prepare("INSERT INTO changes VALUES(?,?,?)").run(
    row.project,
    row.id,
    JSON.stringify(event),
  );
}

function insert(db, project, id, parent, agentId, title, description, state) {
  db.prepare(
    `INSERT INTO requirements(project,id,parent,agentId,title,description,state)
    VALUES(?,?,?,?,?,?,?)`,
  ).run(project, id, parent, agentId, title, description, state);
  return get(db, project, id);
}

export function enqueue(db, project, tasks, payload, retry) {
  const id = retry ? payload.taskId : payload.id;
  if (typeof id !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id))
    throw new Error("无效需求 ID");
  const task = tasks.find((t) => t.id === id);
  const row = get(db, project.id, id);
  let title, description, message;
  if (retry) {
    if (
      !row ||
      row.parent ||
      !["failed", "blocked"].includes(row.state) ||
      task?.status !== row.state ||
      task.updatedAt !== payload.expectedAt
    )
      throw new Error("需求已更新或无法重试，请刷新");
    message = clean(payload.message ?? "", 2000);
  } else {
    title = eventTitle(clean(payload.title, 100));
    description = clean(payload.description ?? "", 4000);
    if (row || task) {
      if (row && !row.parent && row.title === title && row.description === description)
        return;
      throw new Error("需求 ID 已被使用");
    }
  }
  if (identify(project.path) !== project.id) throw new Error("项目路径已改变");
  const routes = routesFor(project.path);
  if (
    !Object.hasOwn(routes, "tl") ||
    routes.tl.error ||
    !Object.entries(routes).some(([role, r]) => role !== "tl" && !r.error)
  )
    throw new Error("请先配置技术负责人和至少一位其他成员的派工设置");
  if (retry) resumeTask(db, project, id);
  else
    planFeature(
      db,
      project,
      id,
      title,
      payload.size,
      payload.implement === true ? policyFor(db, project.id).level : 0,
    );
  authorize(db, project.id, id, payload.implement === true && !retry, routes, retry);
  if (retry) {
    const messages = JSON.parse(row.messages);
    if (message) messages.push(message);
    db.prepare(
      "UPDATE requirements SET state='queued',messages=? WHERE project=? AND id=?",
    ).run(JSON.stringify(messages), project.id, id);
    record(
      db,
      { ...row, state: "queued" },
      message ? "补充后重试 · " + message : "重新提交",
      task.updatedAt,
    );
  } else {
    record(
      db,
      insert(db, project.id, id, null, "tl", title, description, "queued"),
      "已提交，等待技术负责人接单",
    );
  }
  const providers = Object.fromEntries(
    Object.entries(routes)
      .filter(([, r]) => !r.error)
      .map(([role, r]) => [role, r.provider]),
  );
  db.prepare("UPDATE requirements SET providers=? WHERE project=? AND id=?").run(
    JSON.stringify(providers),
    project.id,
    id,
  );
  return id;
}

export function kickFailed(projectId, id) {
  write((db) => {
    const row = get(db, projectId, id);
    if (row?.state === "queued") close(db, row, "failed", "无法启动派工，请检查安装后重试");
  });
}

export function attachRequirements(db, projectId, tasks) {
  for (const row of db
    .prepare(
      "SELECT id,parent,state,result,(SELECT started FROM permits p WHERE p.project=requirements.project AND p.id=requirements.id) AS started FROM requirements WHERE project=? ORDER BY rowid",
    )
    .iterate(projectId)) {
    const task = tasks.get(row.id);
    if (!task) continue;
    task.localExecution = true;
    task.result = ["queued", "running"].includes(row.state) ? "" : row.result;
    if (row.parent) {
      task.parentId = row.parent;
      tasks.get(row.parent)?.children.push(row.id);
    } else {
      task.isRequirement = true;
      const f = readFlow(db, projectId, row.id);
      if (f) task.status = f.phase === "COMPLETED" ? "done" : row.state;
      if (f?.phase === "CANCELLED") task.executed = true;
      if (row.started) {
        if (!f?.workspace || f.shipping || f.sha || f.phase === "CANCELLED")
          task.executed = true;
      }
      task.children = [];
    }
    if (["queued", "running"].includes(row.state)) task.status = "running";
  }
}

export function claim(projectId, id) {
  const token = randomUUID();
  return write((db) => {
    if (
      !db
        .prepare(
          `UPDATE requirements SET state='running',token=?,deadline=?
      WHERE project=? AND id=? AND parent IS NULL AND state='queued'`,
        )
        .run(token, Date.now() + leaseMs, projectId, id).changes
    )
      return null;
    const row = get(db, projectId, id);
    const permit = db
      .prepare("SELECT * FROM permits WHERE project=? AND id=?")
      .get(projectId, id);
    const policy = policyFor(db, projectId);
    if (
      permit?.revision &&
      (policy.revision !== permit.revision || policy.paused || !policy.level)
    ) {
      end(db, row, "blocked", "授权已变更，请重新核对");
      return null;
    }
    record(db, row, "技术负责人已接单");
    return {
      governance: activate(
        db,
        projectId,
        id,
        db.prepare("SELECT path FROM projects WHERE id=?").get(projectId).path,
        row.title,
        permit?.revision ? policy.level : 0,
      ),
      projectId,
      id,
      token,
      path: db.prepare("SELECT path FROM projects WHERE id=?").get(projectId).path,
      title: row.title,
      description: row.description,
      previousResult: row.result,
      providers: JSON.parse(row.providers),
      accounts: JSON.parse(permit?.accounts ?? "{}"),
      revision: permit?.revision,
      messages: JSON.parse(row.messages),
      children: db
        .prepare(
          "SELECT id,agentId,title,description AS brief,state AS status,result FROM requirements WHERE project=? AND parent=? ORDER BY rowid",
        )
        .all(projectId, id),
    };
  });
}

export function heartbeat({ projectId, id, token }) {
  const now = Date.now();
  return !!connect()
    .prepare(
      `UPDATE requirements SET deadline=? WHERE project=? AND id=? AND token=? AND deadline>?`,
    )
    .run(now + leaseMs, projectId, id, token, now).changes;
}

function owned(db, job) {
  const row = get(db, job.projectId, job.id);
  if (!row || !job.token || row.token !== job.token || row.deadline <= Date.now())
    throw new Error("任务执行权已失效");
  return row;
}

export function permission(job, start = false) {
  const db = connect();
  owned(db, job);
  boundProject(db, job.projectId);
  const policy = policyFor(db, job.projectId);
  check(
    job.revision && policy.revision === job.revision && policy.level > 0 && !policy.paused,
    "授权已变更或已暂停，已停止后续操作",
  );
  if (start)
    check(
      db
        .prepare("UPDATE permits SET started=1 WHERE project=? AND id=? AND started=0")
        .run(job.projectId, job.id).changes === 1,
      "已开始执行，请勿重复派工",
    );
  return policy;
}

export function progress(job, message) {
  write((db) => record(db, owned(db, job), clean(message, 4000)));
}

export function recordStage(job, stage) {
  write((db) => {
    const root = owned(db, job);
    const { id, agentId, status, provider, kind, model, tokens, durationMs } = stage;
    const row = id === root.id ? root : get(db, root.project, id);
    if (
      !row ||
      (row !== root && row.parent !== root.id) ||
      row.state !== "running" ||
      row.agentId !== agentId ||
      status !== "running" ||
      !["OpenAI", "Anthropic", "Google"].includes(provider) ||
      ![model, kind].every(
        (v) =>
          v === undefined ||
          (typeof v === "string" &&
            /^[a-zA-Z0-9_.:-]{1,120}$/.test(v) &&
            !sensitive.test(v)),
      ) ||
      ![tokens, durationMs].every(
        (v) => v === undefined || (Number.isSafeInteger(v) && v >= 0),
      )
    )
      throw new Error("无效派工事件");
    record(db, row, clean(stage.message, 360), undefined, {
      provider,
      kind,
      model,
      tokens,
      durationMs,
      requestedEffort: optionalEffort(stage.requestedEffort),
      effort: optionalEffort(stage.effort),
    });
  });
}

export function startChildren(job, children) {
  write((db) => {
    for (const childSpec of children) {
      const { agentId, title, brief, id: oldId } = childSpec;
      const row = owned(db, job);
      if (
        typeof agentId !== "string" ||
        agentId === "tl" ||
        !/^[a-zA-Z0-9_.:-]{1,120}$/.test(agentId) ||
        sensitive.test(agentId)
      )
        throw new Error("无效成员");
      const id = oldId ?? randomUUID();
      let child;
      if (oldId != null) {
        child = get(db, row.project, id);
        if (
          child?.parent !== row.id ||
          child.agentId !== agentId ||
          child.title !== eventTitle(title) ||
          child.description !== clean(brief, 6000) ||
          !["blocked", "failed"].includes(child.state)
        )
          throw new Error("子任务不可重试");
        db.prepare(
          "UPDATE requirements SET state='running',result='' WHERE project=? AND id=?",
        ).run(row.project, id);
        child.state = "running";
      } else
        child = insert(
          db,
          row.project,
          id,
          row.id,
          agentId,
          eventTitle(title),
          clean(brief, 6000),
          "running",
        );
      record(db, child, "技术负责人已派工");
      record(db, row, "派工给 " + agentId + " · " + child.title);
      childSpec.id = id;
    }
  });
}

function close(db, row, state, result) {
  if (!["review", "failed", "blocked"].includes(state)) throw new Error("无效交付状态");
  result = clean(result, 24000);
  if (!row.parent) checkpoint(db, row.project, row.id, state, result);
  db.prepare(
    "UPDATE requirements SET state=?,token=NULL,deadline=NULL,result=? WHERE project=? AND id=?",
  ).run(state, result, row.project, row.id);
  record(
    db,
    { ...row, state },
    row.parent && state === "review" ? "已提交交付内容" : result,
  );
  if (!row.parent) syncFlow(db, row.project, row.id);
}

export function finishChild(job, id, status, result) {
  write((db) => {
    owned(db, job);
    const child = get(db, job.projectId, id);
    if (child?.parent !== job.id || child.state !== "running")
      throw new Error("子任务不可更新");
    close(db, child, status, result);
  });
}

function end(db, row, status, result) {
  const active = db
    .prepare("SELECT * FROM requirements WHERE project=? AND parent=? AND state='running'")
    .all(row.project, row.id);
  if (active.length && status === "review") throw new Error("仍有子任务执行中");
  for (const child of active) close(db, child, "failed", "执行中断，请核对后重试");
  close(db, row, status, result);
}

export function finish(job, status, result) {
  write((db) => end(db, owned(db, job), status, result));
}

export function recover() {
  return write((db) => {
    for (const row of db
      .prepare("SELECT * FROM requirements WHERE state='running' AND deadline<=?")
      .all(Date.now()))
      end(db, row, "failed", "执行中断，请核对已有交付后重试");
    return db
      .prepare(
        "SELECT project AS projectId,id FROM requirements WHERE state='queued' ORDER BY rowid",
      )
      .all();
  });
}

export function cancelFeature(db, p, id) {
  const row = get(db, p, id);
  const flow = readFlow(db, p, id);
  check(
    row &&
      !row.parent &&
      ["queued", "running"].includes(row.state) &&
      flow &&
      flow.phase !== "DELIVERING",
    "当前不能取消",
  );
  end(db, row, "failed", "客户已取消");
  checkpoint(db, p, id, "cancelled", "客户已取消");
  syncFlow(db, p, id);
}
