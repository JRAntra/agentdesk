// Conversation between the owner and the project's PM. The PM uses the Tech Leader's model route.
// Messages stay in the local database. They are never written to .agentdesk/.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { delegate } from "./dispatch.mjs";
import { projectId as identify, sensitive } from "./events.mjs";
import { toolPath } from "./executor.mjs";
import { routesFor } from "./routes.mjs";
import { cmd } from "./setup.mjs";
import { apply, connect } from "./store.mjs";

const script = fileURLToPath(import.meta.url);
// The CLI is stopped after 150 s, and a reply may need a lookup and an answer.
export const staleMs = 340000;
const keep = 300;
const shown = 80;
const marker = "AGENTDESK_REQUIREMENT";
const lookupMarker = "AGENTDESK_LOOKUP";

export function initChat(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS chats(
    project TEXT, id TEXT, role TEXT, kind TEXT, text TEXT DEFAULT '',
    ref TEXT, proposal TEXT, state TEXT, at TEXT,
    PRIMARY KEY(project,id));
    CREATE INDEX IF NOT EXISTS chats_by_project ON chats(project,at);
    CREATE TABLE IF NOT EXISTS chatPrefs(project TEXT PRIMARY KEY, code INTEGER);`);
}

// Whether the PM may send tracked file contents to the model. Off until the owner turns it on.
export function codeAccess(db, projectId) {
  return !!db.prepare("SELECT code FROM chatPrefs WHERE project=?").get(projectId)?.code;
}

export function setCodeAccess(db, projectId, on) {
  if (typeof on !== "boolean") throw new Error("请选择是否允许查阅代码");
  db.prepare("INSERT OR REPLACE INTO chatPrefs(project,code) VALUES(?,?)").run(projectId, on ? 1 : 0);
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
    throw new Error("请先在「Agent 团队」配置技术负责人的派工模型，PM 对话使用同一模型");
  const waiting = db
    .prepare("SELECT * FROM chats WHERE project=? AND state='pending'")
    .all(project.id);
  if (waiting.some((row) => fresh(row)))
    throw new Error("PM 正在回复，请稍候");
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

export function instruction(code, looked) {
  return [
    "AGENTDESK_CHAT 你是本项目的项目经理（PM），正在与客户（项目负责人）实时对话。",
    "参考材料中 history 是此前的对话（role 为 user 是客户，tl 是你），question 是客户最新的消息，tasks 是项目工单与需求的真实状态，codebase 是代码库概况：分支、最近提交、已跟踪文件列表和未提交改动。",
    "综合工单和代码库回答：进度和决定以 tasks 为准，实现现状以代码为准，两者不一致时明确指出。只依据材料作答，没有依据就如实说明，不要编造，不要声称已经修改代码、测试或发布。",
    code
      ? looked
        ? "lookup 中是你上一步要求查阅的文件内容（长文件只保留开头和搜索词附近的段落并标注行号，疑似敏感信息的行已隐去，敏感内容过多的文件列在 skipped 中）和关键词搜索结果。基于它们作答，引用代码时注明文件路径，不要再请求查阅。"
        : "如果回答需要看代码内容，只输出一行 " +
          lookupMarker +
          ' {"files":["从 codebase.files 中原样选取的路径，最多 8 个"],"search":["要在代码中搜索的关键词或标识符，最多 5 个"]}，不要输出其他任何内容。不需要看代码就直接回答。'
      : "客户没有开启「允许查阅代码」，你只能看到文件列表和提交记录，看不到代码内容。问题需要代码细节时，基于已有信息回答，并说明开启该选项后可以查阅代码。",
    "如果客户描述了一项需要团队实现的新需求或改动，先确认理解并给出简短方案，然后在回复最后单独一行输出 " +
      marker +
      ' {"title":"不超过60字的需求标题","description":"使用场景、期望结果和验收条件"}，供客户一键提交。只有确实需要实现时才输出，且最多一行。',
    "使用简洁的中文纯文本，不用 Markdown 标题，通常 500 字以内。",
  ].join("\n");
}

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

const git = (path, ...args) =>
  cmd("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: path });
const clip = (text, n) => (text.length > n ? text.slice(0, n) : text);

// What the PM may read. Wider than safePath (which limits what automation may change):
// manifests, Dockerfiles and .github are fine to read. Secrets, keys and lockfiles are not.
export function readable(p) {
  return (
    typeof p === "string" &&
    p.length <= 240 &&
    !sensitive.test(p) &&
    p
      .split("/")
      .every(
        (name) =>
          name &&
          name !== "." &&
          name !== ".." &&
          !/[\p{Cc}\p{Cf}]/u.test(name) &&
          !/^(node_modules|vendor|\.git|credentials?|secrets?|\.env(\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.ssh|\.aws|id_(rsa|dsa|ecdsa|ed25519).*|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$|\.(pem|p12|key|pfx|crt|cer|kdbx|db|sqlite3?|keystore|jks|lock|tfstate)$/i.test(
            name
          )
      )
  );
}

// Repository facts any reply may use: names and commit subjects, never file contents.
export async function overview(path) {
  const [branch, log, files, status] = await Promise.all([
    git(path, "symbolic-ref", "--short", "HEAD"),
    git(path, "log", "-15", "--format=%h %cs %s"),
    git(path, "ls-files", "-z"),
    git(path, "status", "--porcelain"),
  ]);
  if (!files.ok) return { git: false, tracked: new Set() };
  const tracked = files.out.split("\0").filter(readable);
  let listed = [],
    size = 0;
  for (const f of tracked) {
    if (size + f.length > 12000) break;
    listed.push(f);
    size += f.length + 3;
  }
  return {
    git: true,
    tracked: new Set(tracked),
    summary: {
      branch: branch.ok ? branch.out.trim() : "",
      commits: log.ok
        ? log.out.split("\n").filter((l) => l && !sensitive.test(l)).map((l) => clip(l, 160))
        : [],
      files: listed,
      totalFiles: tracked.length,
      uncommitted: status.ok
        ? status.out
            .split("\n")
            .map((l) => l.slice(3).trim())
            .filter(readable)
            .slice(0, 30)
        : [],
    },
  };
}

export function parseLookup(answer) {
  const line = answer
    .trim()
    .split("\n")
    .find((l) => l.trim().startsWith(lookupMarker));
  if (!line) return null;
  try {
    const raw = JSON.parse(line.trim().slice(lookupMarker.length));
    const files = (Array.isArray(raw?.files) ? raw.files : [])
      .filter((f) => typeof f === "string")
      .slice(0, 8);
    const search = (Array.isArray(raw?.search) ? raw.search : [])
      .filter(
        (t) =>
          typeof t === "string" &&
          t.trim().length >= 2 &&
          t.length <= 60 &&
          !sensitive.test(t) &&
          !/[\p{Cc}\p{Cf}]/u.test(t)
      )
      .map((t) => t.trim())
      .slice(0, 5);
    return files.length || search.length ? { files, search } : null;
  } catch {
    return null;
  }
}

// Reads what the PM asked for: tracked files only, inside the project, secrets skipped.
// Long files keep their head and the passages around the search terms.
export function excerpt(text, terms, limit) {
  if (text.length <= limit) return { content: text };
  const lines = text.split("\n");
  const wanted = terms.map((t) => t.toLowerCase());
  const keep = new Set();
  for (let i = 0; i < Math.min(lines.length, 40); i++) keep.add(i);
  lines.forEach((l, i) => {
    if (wanted.some((t) => l.toLowerCase().includes(t)))
      for (let j = Math.max(0, i - 12); j <= Math.min(lines.length - 1, i + 25); j++) keep.add(j);
  });
  let out = "",
    last = -1;
  for (const i of [...keep].sort((x, y) => x - y)) {
    const piece = (i !== last + 1 ? "…（第 " + (i + 1) + " 行）\n" : "") + lines[i] + "\n";
    if (out.length + piece.length > limit) break;
    out += piece;
    last = i;
  }
  return { content: out, truncated: true };
}

// Reads what the PM asked for: tracked files only, inside the project, secrets hidden.
export async function lookup(path, tracked, request) {
  const root = await realpath(path);
  const files = [],
    skipped = [],
    matches = [];
  // Search first: matching lines are small and show where to look.
  let searchBudget = 6000;
  for (const term of request.search) {
    const r = await git(root, "grep", "-n", "-I", "-i", "-F", "--no-color", "--max-count=3", "-e", term, "--");
    const lines = (r.ok ? r.out.split("\n") : [])
      .map((l) => /^(.+?):(\d+):(.*)$/.exec(l))
      .filter((m) => m && tracked.has(m[1]) && !sensitive.test(m[3]))
      .slice(0, 20)
      .map((m) => m[1] + ":" + m[2] + ": " + clip(m[3].trim(), 200));
    const size = lines.join("\n").length;
    if (!lines.length || size > searchBudget) continue;
    matches.push({ term, lines });
    searchBudget -= size;
  }
  let budget = 36000;
  const share = Math.max(6000, Math.floor(budget / Math.max(1, request.files.length)));
  for (const f of request.files) {
    if (!tracked.has(f) || budget < 1500) continue;
    try {
      const real = await realpath(join(root, f));
      if (!real.startsWith(root + "/") || (await stat(real)).size > 800000) continue;
      let text = await readFile(real, "utf8");
      if (text.includes("\0")) continue;
      // Hide only the lines that look like secrets. Skip a file that is mostly such lines.
      const lines = text.split("\n");
      const hidden = lines.filter((l) => sensitive.test(l)).length;
      if (hidden > 20 || hidden > lines.length / 4) {
        skipped.push(f);
        continue;
      }
      if (hidden) text = lines.map((l) => (sensitive.test(l) ? "[已隐去疑似敏感信息的一行]" : l)).join("\n");
      // A secret can span lines. Never send what the filter still flags.
      if (sensitive.test(text)) {
        skipped.push(f);
        continue;
      }
      const part = excerpt(text, request.search, Math.min(share, budget));
      files.push({ path: f, ...part });
      budget -= part.content.length;
    } catch {}
  }
  return { files, skipped, matches };
}

function progress(projectId, id, text) {
  const db = connect();
  db.prepare("UPDATE chats SET text=? WHERE project=? AND id=? AND state='pending'").run(
    text,
    projectId,
    id
  );
}

export async function askLead(project, payload, signal, task) {
  const route = routesFor(project.path).tl;
  if (!route || route.error) return { error: "route_unavailable" };
  return delegate(
    project.path,
    {
      role: "tl",
      title: "PM 对话",
      brief: "项目经理（PM）。结合工单状态与代码库现状回答客户问题、汇报进度。不得派工、修改代码或执行操作。",
      task,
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
    const code = codeAccess(db, projectId);
    const repo = await overview(project.path);
    const base = {
      project: project.name,
      now: new Date().toISOString(),
      history,
      question: question?.text ?? "",
      tasks: summarize(tasks),
      codebase: repo.git ? { ...repo.summary, contents: code } : { git: false },
    };
    let output = await ask(project, base, undefined, instruction(code && repo.git, false));
    let sources = [];
    const wanted =
      code && repo.git && typeof output.answer === "string" ? parseLookup(output.answer) : null;
    if (wanted) {
      progress(projectId, id, "正在查阅代码：" + [...wanted.files, ...wanted.search].slice(0, 4).join("、"));
      const found = await lookup(project.path, repo.tracked, wanted);
      sources = found.files.map((f) => f.path);
      output = await ask(project, { ...base, lookup: found }, undefined, instruction(true, true));
    }
    if (output.error || typeof output.answer !== "string")
      return finishChat(projectId, id, {
        error: errors[output.error] ?? "回复未完成，请检查模型服务和派工设置后重试",
      });
    const reply = parseReply(
      output.answer
        .replace(/^AGENTDESK_CHAT\s*/i, "")
        .split("\n")
        .filter((l) => !l.trim().startsWith(lookupMarker))
        .join("\n")
    );
    if (reply.text && sources.length) reply.text += "\n\n（已查阅：" + sources.join("、") + "）";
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
