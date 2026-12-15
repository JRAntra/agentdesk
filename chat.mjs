// Conversation between the owner and the project's Tech Leader.
// Messages stay in the local database. They are never written to .agentdesk/.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { delegate } from "./dispatch.mjs";
import { projectId as identify, sensitive } from "./events.mjs";
import { toolPath } from "./executor.mjs";
import { routesFor } from "./routes.mjs";
import { apply, connect } from "./store.mjs";

const script = fileURLToPath(import.meta.url);
// The CLI is stopped after 150 s. A reply still pending after that is stale.
export const staleMs = 200000;
const keep = 300;
const shown = 80;
const marker = "AGENTDESK_REQUIREMENT";

export function initChat(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS chats(
    project TEXT, id TEXT, role TEXT, kind TEXT, text TEXT DEFAULT '',
    ref TEXT, proposal TEXT, state TEXT, at TEXT,
    PRIMARY KEY(project,id));
    CREATE INDEX IF NOT EXISTS chats_by_project ON chats(project,at);`);
}

function clean(value, limit) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > limit ||
    sensitive.test(value) ||
    /[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\r\t]/g, ""))
  )
    throw new Error("请检查消息长度，并移除敏感信息或控制字符");
  return value.trim();
}

function later(db, projectId) {
  const last = db
    .prepare("SELECT MAX(at) AS at FROM chats WHERE project=?")
    .get(projectId)?.at;
  return new Date(
    Math.max(Date.now(), last ? Date.parse(last) + 1 : 0)
  ).toISOString();
}

function add(db, projectId, row) {
  const id = randomUUID();
  db.prepare(
    "INSERT INTO chats(project,id,role,kind,text,ref,proposal,state,at) VALUES(?,?,?,?,?,?,?,?,?)"
  ).run(
    projectId,
    id,
    row.role,
    row.kind,
    row.text ?? "",
    row.ref ?? null,
    null,
    row.state ?? "done",
    later(db, projectId)
  );
  db.prepare(
    `DELETE FROM chats WHERE project=? AND id NOT IN
      (SELECT id FROM chats WHERE project=? ORDER BY at DESC LIMIT ?)`
  ).run(projectId, projectId, keep);
  return id;
}

const fresh = (row, now = Date.now()) =>
  row.state !== "pending" || now - Date.parse(row.at) < staleMs;

function present(row, now) {
  const message = {
    id: row.id,
    role: row.role,
    kind: row.kind,
    text: row.text,
    at: row.at,
    state: row.state,
  };
  if (row.ref) message.ref = row.ref;
  if (row.proposal) {
    try {
      message.proposal = JSON.parse(row.proposal);
    } catch {}
  }
  if (!fresh(row, now)) {
    message.state = "failed";
    message.text = "回复超时，请检查模型服务后重新发送";
  }
  return message;
}

export function chatFor(db, projectId) {
  const now = Date.now();
  return db
    .prepare(
      "SELECT * FROM (SELECT rowid AS n,* FROM chats WHERE project=? ORDER BY at DESC, n DESC LIMIT ?) ORDER BY at, n"
    )
    .all(projectId, shown)
    .map((row) => present(row, now));
}

// Called inside the store transaction. Returns the id of the pending reply.
export function sendChat(db, project, payload) {
  const text = clean(payload.text, 2000);
  if (identify(project.path) !== project.id) throw new Error("项目路径已改变");
  const routes = routesFor(project.path);
  if (!Object.hasOwn(routes, "tl") || routes.tl.error)
    throw new Error("请先在「Agent 团队」配置技术负责人的派工模型");
  const waiting = db
    .prepare("SELECT * FROM chats WHERE project=? AND state='pending'")
    .all(project.id);
  if (waiting.some((row) => fresh(row)))
    throw new Error("Tech Leader 正在回复，请稍候");
  for (const row of waiting)
    db.prepare(
      "UPDATE chats SET state='failed',text=? WHERE project=? AND id=?"
    ).run("回复超时，请检查模型服务后重新发送", project.id, row.id);
  add(db, project.id, { role: "user", kind: "message", text });
  return add(db, project.id, { role: "tl", kind: "message", state: "pending" });
}

export function noteRequirement(db, projectId, requirementId, title) {
  add(db, projectId, {
    role: "user",
    kind: "requirement",
    text: title,
    ref: requirementId,
  });
}

export function clearChat(db, projectId) {
  db.prepare("DELETE FROM chats WHERE project=?").run(projectId);
}

// The lead may attach one requirement proposal as the final marker line.
export function parseReply(answer) {
  const lines = answer.trim().split("\n");
  let proposal;
  const index = lines.findLastIndex((line) => line.trim().startsWith(marker));
  if (index >= 0) {
    try {
      const raw = JSON.parse(lines[index].trim().slice(marker.length));
      const title = clean(
        String(raw?.title ?? "").trim().replace(/\s+/g, " ").slice(0, 100),
        100
      );
      const description = raw?.description
        ? clean(String(raw.description).trim().slice(0, 4000), 4000)
        : "";
      proposal = { title, description };
    } catch {
      proposal = undefined;
    }
    lines.splice(index, 1);
  }
  const text = lines.join("\n").trim();
  return { text: text || (proposal ? "建议把这项工作记录为需求。" : ""), proposal };
}

export function finishChat(projectId, id, { text, proposal, error }) {
  const db = connect();
  db.exec("BEGIN IMMEDIATE");
  try {
    const changed = db
      .prepare(
        "UPDATE chats SET state=?,text=?,proposal=? WHERE project=? AND id=? AND state='pending'"
      )
      .run(
        error ? "failed" : "done",
        error ?? text,
        proposal ? JSON.stringify(proposal) : null,
        projectId,
        id
      ).changes;
    db.exec("COMMIT");
    return changed === 1;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function kickChat(projectId, id) {
  const env = { ...process.env, PATH: toolPath };
  delete env.AGENT_DESK_TOKEN;
  const child = spawn(process.execPath, [script, projectId, id], {
    env,
    detached: true,
    stdio: "ignore",
  });
  child.on("error", () =>
    finishChat(projectId, id, { error: "无法启动对话进程，请检查安装后重试" })
  );
  child.unref();
}

const errors = {
  account_changed: "Claude 账号已变更，请核对成员设置",
  provider_changed: "提供商已变更，请核对成员设置",
  route_unavailable: "请检查技术负责人的派工配置",
  model_mismatch: "返回模型与配置不符",
  model_unavailable: "所选模型不可用",
  quota: "模型额度不足或受到限流",
  login_required: "请先登录对应的模型服务",
  cli_not_found: "未找到模型客户端",
  timeout: "模型响应超时",
  busy: "并发调用过多，请稍后重试",
  redaction_required: "对话或工单中含有疑似敏感信息，已停止发送",
  redact_output: "模型输出包含敏感信息，已拦截",
};

const instruction = [
  "AGENTDESK_CHAT 你是本项目的 Tech Leader，正在与客户（项目负责人）实时对话。",
  "参考材料中 history 是此前的对话（role 为 user 是客户，tl 是你），question 是客户最新的消息，tasks 是项目当前工单与需求的真实状态。",
  "回答客户的问题，同步和汇报工作进展。只依据 tasks 中的记录说明进度、结果和需要客户决定的事项，没有记录就如实说明，不要编造，不要声称已经修改代码、测试或发布。",
  "如果客户描述了一项需要团队实现的新需求或改动，先确认理解并给出简短方案，然后在回复最后单独一行输出 " +
    marker +
    ' {"title":"不超过60字的需求标题","description":"使用场景、期望结果和验收条件"}，供客户一键提交。只有确实需要实现时才输出，且最多一行。',
  "使用简洁的中文纯文本，不用 Markdown 标题，通常 400 字以内。",
].join("\n");

function summarize(tasks) {
  return tasks.slice(0, 20).map((t) => ({
    id: t.id.slice(0, 8),
    title: t.title,
    status: t.status,
    owner: t.agentId,
    type: t.isRequirement ? "requirement" : t.parentId ? "subtask" : "task",
    updated: t.updatedAt,
    latest: t.events.at(-1)?.message?.slice(0, 200) ?? "",
    ...(t.result ? { result: t.result.slice(0, 600) } : {}),
  }));
}

async function askLead(project, payload, signal) {
  const route = routesFor(project.path).tl;
  if (!route || route.error) return { error: "route_unavailable" };
  return delegate(
    project.path,
    {
      role: "tl",
      title: "TL 对话",
      task: instruction,
      context: JSON.stringify(payload),
      expectedProvider: route.provider,
      expectedAccount:
        route.provider === "claude" ? (route.account ?? "default") : undefined,
    },
    signal,
    // Chat turns are not tickets. Keep stage telemetry out of the board.
    { id: randomUUID(), record() {} }
  );
}

export async function respond(projectId, id, ask = askLead) {
  const db = connect();
  const row = db
    .prepare("SELECT * FROM chats WHERE project=? AND id=?")
    .get(projectId, id);
  if (!row || row.state !== "pending") return;
  try {
    const project = db
      .prepare("SELECT id,name,path FROM projects WHERE id=?")
      .get(projectId);
    if (!project || identify(project.path) !== projectId)
      return finishChat(projectId, id, { error: "项目路径已改变，请检查项目设置" });
    const { tasks } = await apply("snapshot", { projectId });
    const history = db
      .prepare(
        "SELECT role,kind,text,ref FROM (SELECT rowid AS n,* FROM chats WHERE project=? AND at<? AND state='done' ORDER BY at DESC, n DESC LIMIT 13) ORDER BY at, n"
      )
      .all(projectId, row.at)
      .map((m) => ({
        role: m.role,
        text:
          m.kind === "requirement"
            ? "[已提交需求 " + (m.ref ?? "").slice(0, 8) + "] " + m.text
            : m.text.slice(0, 1500),
      }));
    const question = history.pop();
    const output = await ask(project, {
      project: project.name,
      now: new Date().toISOString(),
      history,
      question: question?.text ?? "",
      tasks: summarize(tasks),
    });
    if (output.error || typeof output.answer !== "string")
      return finishChat(projectId, id, {
        error: errors[output.error] ?? "回复未完成，请检查模型服务和派工设置后重试",
      });
    const reply = parseReply(output.answer.replace(/^AGENTDESK_CHAT\s*/i, ""));
    if (!reply.text)
      return finishChat(projectId, id, { error: "模型未返回内容，请重试" });
    return finishChat(projectId, id, reply);
  } catch {
    return finishChat(projectId, id, {
      error: "回复未完成，请检查模型服务和派工设置后重试",
    });
  }
}

if (process.argv.length === 4 && resolve(process.argv[1]) === script)
  await respond(process.argv[2], process.argv[3]);
