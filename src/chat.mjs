import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { clip, detach, git, later, listing, projectId as identify, sensitive, valid } from "./util.mjs";
import { connect, tx } from "./db.mjs";
import { delegate, problem, routesFor } from "./llm.mjs";
import { tasksFor } from "./store.mjs";
import { readFlow } from "./flow.mjs";
import { gateNames, isProgressQuestion, reviewInfo } from "./review.mjs";

const staleMs = 340000, marker = "AGENTDESK_REQUIREMENT", lookupMarker = "AGENTDESK_LOOKUP", control = /[\p{Cc}\p{Cf}]/u;
const timedOut = "回复超时，请检查模型服务后重新发送", unfinished = "回复未完成，请检查模型服务和派工设置后重试", noStart = "无法启动对话进程，请检查安装后重试";

export const codeAccess = (db, p) => !!db.prepare("SELECT code FROM chatPrefs WHERE project=?").get(p)?.code;
export function setCodeAccess(db, p, on) {
  if (typeof on !== "boolean") throw new Error("请选择是否允许查阅代码");
  db.prepare("INSERT OR REPLACE INTO chatPrefs(project,code) VALUES(?,?)").run(p, on ? 1 : 0);
}
function clean(v, limit) {
  if (!valid(v, limit)) throw new Error("消息过长，或含敏感信息、控制字符");
  return v.trim();
}
function add(db, p, role, kind, text = "", ref = null, state = "done") {
  const id = randomUUID(), at = later(db.prepare("SELECT MAX(at) at FROM chats WHERE project=?").get(p)?.at);
  db.prepare("INSERT INTO chats(project,id,role,kind,text,ref,proposal,state,at) VALUES(?,?,?,?,?,?,?,?,?)").run(p, id, role, kind, text, ref, null, state, at);
  db.prepare("DELETE FROM chats WHERE project=? AND id NOT IN (SELECT id FROM chats WHERE project=? ORDER BY at DESC LIMIT 300)").run(p, p);
  return id;
}
const fresh = (row, now = Date.now()) => row.state !== "pending" || now - Date.parse(row.at) < staleMs;
// Simple status questions have an authoritative local answer. Don't send a
// project snapshot to a model or wait for a repository scan to answer them.
function progressReply(db, p, text, at) {
  if (!isProgressQuestion(text)) return;
  const row = db.prepare("SELECT id,title,state,result FROM requirements WHERE project=? AND parent IS NULL ORDER BY rowid DESC LIMIT 1").get(p);
  if (!row) return;
  if (at && !db.prepare("SELECT 1 FROM changes WHERE project=? AND task=? AND json_extract(data,'$.at')<=?").get(p, row.id, at)) return;
  const f = readFlow(db, p, row.id), review = reviewInfo(f);
  const status = { queued: "排队中", running: "执行中", failed: "执行暂停", blocked: "待确认", review: "待验收", done: "已完成" };
  const gates = (f?.gates ?? []).filter(g => g.codeVersion === f.codeVersion);
  const passed = gates.filter(g => g.pass && g.name !== "implementation").map(g => gateNames[g.name] || g.name);
  const last = db.prepare("SELECT data FROM changes WHERE project=? AND task=? ORDER BY rowid DESC LIMIT 1").get(p, row.id);
  const state = f?.phase === "COMPLETED" ? "done" : row.state;
  const workflowStatus = { question: "待补充需求", confirm: "待确认方案", trial: "待整体验收",
    unverified: "未验证", paused: "已暂停", cancelled: "已取消", accepted: "已签收" }[f?.v7?.state];
  const detail = review ? ["卡在" + review.name + "，需要人工复核。", review.reason,
    ...review.items.map((s,i) => (i + 1) + ". " + s)].join("\n") :
    f?.reason || (!["running", "queued"].includes(state) && row.result) || (last && JSON.parse(last.data).message);
  return { ref: row.id, text: ["「" + row.title + "」" + (workflowStatus || status[state] || state),
    f && (f.calls + " 次调用 · " + f.tokens.toLocaleString("en-US") + " Token · " + f.repairs + " 轮修复"),
    passed.length && "已通过 " + passed.join("、"), clip(detail, 1600)].filter(Boolean).join("\n") };
}

// A previous chat worker could exit before it even reserved a model call.
// Recover only the latest unanswered local query. Never resend a paid request.
export function recoverProgress(db) {
  for (const row of db.prepare("SELECT * FROM chats WHERE role='tl' AND state='pending'").all()) {
    if (fresh(row)) continue;
    const [last, prev] = db.prepare("SELECT * FROM chats WHERE project=? ORDER BY at DESC,rowid DESC LIMIT 2").all(row.project);
    if (last.id !== row.id || prev?.role !== "user" || prev.kind !== "message") continue;
    const reply = progressReply(db, row.project, prev.text, prev.at);
    if (reply) db.prepare("UPDATE chats SET state='done',text=?,ref=? WHERE project=? AND id=? AND state='pending'")
      .run("本机补答 · " + reply.text, reply.ref, row.project, row.id);
  }
}
export function chatFor(db, p) {
  const now = Date.now();
  return db.prepare("SELECT * FROM (SELECT rowid n,* FROM chats WHERE project=? ORDER BY at DESC, n DESC LIMIT 80) ORDER BY at, n").all(p).map((row) => {
    const m = { id: row.id, role: row.role, kind: row.kind, text: row.text, at: row.at, state: row.state };
    if (row.ref) m.ref = row.ref;
    if (row.proposal) try { m.proposal = JSON.parse(row.proposal); } catch {}
    if (!fresh(row, now)) Object.assign(m, { state: "failed", text: timedOut });
    return m;
  });
}
export function sendChat(db, project, payload) {
  const text = clean(payload.text, 2000);
  if (identify(project.path) !== project.id) throw new Error("项目路径已改变");
  const reply = progressReply(db, project.id, text);
  if (!reply) {
    const tl = routesFor(project.path).tl;
    if (!tl || tl.error) throw new Error("请先在「Agent 团队」配置 TL 的派工模型");
  }
  const waiting = db.prepare("SELECT * FROM chats WHERE project=? AND state='pending'").all(project.id);
  if (waiting.some((r) => fresh(r))) throw new Error("TL 正在回复，请稍候");
  for (const r of waiting) db.prepare("UPDATE chats SET state='failed',text=? WHERE project=? AND id=?").run(timedOut, project.id, r.id);
  add(db, project.id, "user", "message", text);
  if (reply) {
    add(db, project.id, "tl", "message", reply.text, reply.ref);
    return;
  }
  return add(db, project.id, "tl", "message", "", null, "pending");
}
export const noteRequirement = (db, p, ref, title) => add(db, p, "user", "requirement", title, ref);
export const clearChat = (db, p) => db.prepare("DELETE FROM chats WHERE project=?").run(p);

export function parseReply(answer) {
  const lines = answer.trim().split("\n"), index = lines.findLastIndex((l) => l.trim().startsWith(marker));
  let proposal;
  if (index >= 0) {
    try {
      const raw = JSON.parse(lines[index].trim().slice(marker.length));
      proposal = { title: clean(String(raw?.title ?? "").trim().replace(/\s+/g, " ").slice(0, 100), 100),
        description: raw?.description ? clean(String(raw.description).trim().slice(0, 4000), 4000) : "" };
    } catch {}
    lines.splice(index, 1);
  }
  const text = lines.join("\n").trim();
  return { text: text || (proposal ? "建议把这项工作记录为需求。" : ""), proposal };
}
export const finishChat = (p, id, { text, proposal, error }) => tx((db) =>
  db.prepare("UPDATE chats SET state=?,text=?,proposal=? WHERE project=? AND id=? AND state='pending'")
    .run(error ? "failed" : "done", error ?? text, proposal ? JSON.stringify(proposal) : null, p, id).changes === 1);
const script = fileURLToPath(import.meta.url);
export const kickChat = (p, id) => detach(script, [p, id], () => finishChat(p, id, { error: noStart }))
  .once("exit", () => finishChat(p, id, { error: "对话进程退出，未收到回复。请重新发送。" }));

const instruction = (code, looked) => [
  "AGENTDESK_CHAT Reply to 客户最新消息 in plain Chinese, usually ≤300 characters. Progress comes from 工单, behaviour from the code; flag conflicts; if unknown, say so.",
  !code ? "Code access is off: for code details, say that turning on 允许查阅代码 allows it."
    : looked ? "Answer from 查阅结果, citing file paths; no further lookup."
    : "Need more code than 代码检索? Output only: " + lookupMarker + ' {"files":["≤6 paths or names"],"search":["≤5 keywords"]}',
  "New work for the team? Confirm it, give a short plan, end with one line: " + marker + ' {"title":"≤60 characters","description":"scenario, result, acceptance"}',
].join("\n");

const readable = (p) => typeof p === "string" && p.length <= 240 && !sensitive.test(p) && p.split("/").every((n) => n && n !== "." && n !== ".." && !control.test(n) &&
  !/^(node_modules|vendor|\.git|credentials?|secrets?|\.env(\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.ssh|\.aws|id_(rsa|dsa|ecdsa|ed25519).*|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$|\.(pem|p12|key|pfx|crt|cer|kdbx|db|sqlite3?|keystore|jks|lock|tfstate)$/i.test(n));
const stop = new Set("what where when which with from this that have does should could would make code file the and for how why 在哪 怎么 什么 为什么 哪里".split(" "));
export function terms(text) {
  const found = new Set();
  for (const t of String(text).match(/["'`「“]([^"'`」”]{2,40})["'`」”]|[\w./-]*\.[a-z]{1,5}\b|[A-Za-z_$][\w$]{3,40}/g) ?? []) {
    const v = t.replace(/^["'`「“]|["'`」”]$/g, "");
    if (!stop.has(v.toLowerCase()) && !sensitive.test(v)) found.add(v);
  }
  return [...found].slice(0, 5);
}
async function overview(path, words) {
  const [branch, log, files, status] = await Promise.all([git(path, "symbolic-ref", "--short", "HEAD"), git(path, "log", "-5", "--format=%h %cs %s"),
    git(path, "ls-files", "-z"), git(path, "status", "--porcelain")]);
  if (!files.ok) return { git: false, tracked: [] };
  const tracked = files.out.split("\0").filter(readable), lower = words.map((w) => w.toLowerCase()).filter((w) => w.length >= 3);
  const top = Map.groupBy(tracked, (f) => (f.includes("/") ? f.split("/")[0] + "/" : f));
  const dirty = status.ok ? status.out.split("\n").map((l) => l.slice(3).trim()).filter(readable).slice(0, 10) : [];
  return {
    git: true, tracked,
    text: ["分支 " + (branch.ok ? branch.out.trim() : "未知") + " · 已跟踪 " + tracked.length + " 个文件",
      "目录：" + [...top].slice(0, 30).map(([k, c]) => (k.endsWith("/") ? k + " " + c.length : k)).join(" · "),
      log.ok && log.out.trim() ? "最近提交：\n" + log.out.split("\n").filter((l) => l && !sensitive.test(l)).map((l) => "- " + clip(l, 120)).join("\n") : "",
      dirty.length ? "未提交：" + dirty.join("、") : "",
      lower.length ? "相关文件：" + (tracked.filter((f) => lower.some((w) => f.toLowerCase().includes(w))).slice(0, 15).join("、") || "无") : "",
    ].filter(Boolean).join("\n"),
  };
}
async function hits(root, tracked, flags, term) {
  const r = await git(root, "grep", "-n", "-I", ...flags, "-F", "--no-color", "-e", term, "--");
  return (r.ok ? r.out.split("\n") : []).map((l) => /^(.+?):(\d+):(.*)$/.exec(l)).filter((m) => m && tracked.has(m[1]) && !sensitive.test(m[3]));
}
async function grep(root, tracked, words, budget) {
  const out = [];
  for (const term of words) {
    const lines = (await hits(root, tracked, ["-i", "--max-count=3"], term)).slice(0, 12).map((m) => m[1] + ":" + m[2] + ": " + clip(m[3].trim(), 160));
    const text = lines.join("\n");
    if (!lines.length || text.length > budget) continue;
    out.push("「" + term + "」\n" + text);
    budget -= text.length;
  }
  return out.join("\n");
}
const defines = (w) => {
  const e = w.replace(/\$/g, "\\$");
  return new RegExp("(?:function\\*?|class|def|func|fn|interface|type|struct|enum|const|let|var)\\s+" + e + "\\b|^\\s*(?:export\\s+)?(?:async\\s+)?" + e +
    "\\s*\\(.*\\)\\s*\\{|\\b" + e + "\\s*[:=]\\s*(?:async\\s*)?(?:function|\\()");
};
async function definitions(root, tracked, words) {
  const found = new Map();
  for (const w of words.filter((w) => /^[A-Za-z_$][\w$]{2,}$/.test(w))) {
    const def = defines(w), hit = (await hits(root, tracked, ["-w"], w)).find((m) => def.test(m[3]));
    if (hit) found.set(w, hit[1]);
  }
  return found;
}
const lookedUp = (found) => found.files.map((f) => "=== " + f.path + (f.truncated ? "（节选）" : "") + " ===\n" + f.content).join("\n") +
  (found.matches ? "\n## 搜索\n" + found.matches : "") + (found.skipped.length ? "\n含敏感内容未读取：" + found.skipped.join("、") : "");
export function parseLookup(answer) {
  const line = answer.trim().split("\n").find((l) => l.trim().startsWith(lookupMarker));
  try {
    const raw = JSON.parse(line.trim().slice(lookupMarker.length)), list = (v) => (Array.isArray(v) ? v : []);
    const files = list(raw?.files).filter((f) => typeof f === "string").slice(0, 6);
    const search = list(raw?.search).filter((t) => typeof t === "string" && t.trim().length >= 2 && t.length <= 60 && !sensitive.test(t) && !control.test(t))
      .map((t) => t.trim()).slice(0, 5);
    return files.length || search.length ? { files, search } : null;
  } catch {
    return null;
  }
}
export function excerpt(text, words, limit, expand) {
  if (text.length <= limit) return { content: text };
  const lines = text.split("\n"), wanted = words.map((t) => t.toLowerCase()), keep = new Set([0, 1, 2].filter((i) => i < lines.length));
  lines.forEach((l, i) => {
    if (!(expand ? expand(l) : wanted.some((t) => l.toLowerCase().includes(t)))) return;
    for (let j = Math.max(0, i - 3); j <= Math.min(lines.length - 1, i + 12); j++) keep.add(j);
  });
  let out = "", last = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    const piece = (i !== last + 1 ? "…（第 " + (i + 1) + " 行）\n" : "") + lines[i] + "\n";
    if (out.length + piece.length > limit) break;
    out += piece;
    last = i;
  }
  return { content: out, truncated: true };
}
async function lookup(path, tracked, request, budget = 6000) {
  const root = await realpath(path), files = [], skipped = [], list = [...tracked], set = new Set(list);
  const matches = await grep(root, set, request.search, 800);
  const wanted = [...new Set(request.files.map((f) => set.has(f) ? f : list.find((t) => t.endsWith("/" + f.replace(/^\.?\//, "")))).filter(Boolean))];
  const share = Math.max(1500, Math.floor(budget / Math.max(1, wanted.length)));
  for (const f of wanted) {
    if (budget < 1000) break;
    try {
      const real = await realpath(join(root, f));
      if (!real.startsWith(root + "/") || (await stat(real)).size > 800000) continue;
      let text = await readFile(real, "utf8");
      if (text.includes("\0")) continue;
      const lines = text.split("\n"), hidden = lines.filter((l) => sensitive.test(l)).length;
      if (hidden) text = lines.map((l) => (sensitive.test(l) ? "[已隐去疑似敏感信息的一行]" : l)).join("\n");
      if (hidden > 20 || hidden > lines.length / 4 || sensitive.test(text)) {
        skipped.push(f);
        continue;
      }
      const part = excerpt(text, request.search, Math.min(share, budget), request.expand);
      files.push({ path: f, ...part });
      budget -= part.content.length;
    } catch {}
  }
  return { files, skipped, matches };
}

const priority = { blocked: 0, failed: 1, review: 2, running: 3, todo: 4, done: 5 };
export function digestTasks(tasks, words, limit = 8) {
  const lower = words.map((w) => w.toLowerCase()), top = tasks.filter((t) => !t.parentId), counts = Object.groupBy(top, (t) => t.status);
  const score = (t) => (lower.some((w) => t.title.toLowerCase().includes(w)) ? -10 : 0) + (priority[t.status] ?? 5);
  const ranked = top.map((t, i) => [score(t), i, t]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lines = [...Map.groupBy(ranked, ([, , t]) => t.status + t.agentId + t.title.replace(/\d+/g, "#")).values()].slice(0, limit).map((g) => {
    const t = g[0][2], m = t.events?.at(-1)?.message;
    return "#" + t.id.slice(0, 8) + " [" + t.status + "] " + clip(t.title, 60) + (g.length > 1 ? "（等 " + g.length + " 项同类）" : "") + " · " + t.agentId +
      (t.children?.length ? " · 子任务 " + t.children.length : "") + (m && m !== "创建任务" ? " · " + clip(m, 80) : "") +
      (t.result && ["review", "blocked", "failed"].includes(t.status) ? "\n  结果：" + clip(t.result.replace(/\s+/g, " "), 200) : "");
  });
  return top.length ? "共 " + top.length + " 项：" + Object.entries(counts).map(([k, v]) => k + " " + v.length).join("，") + "\n" + lines.join("\n") : "";
}

async function askLead(project, materials, signal, task) {
  const route = routesFor(project.path).tl;
  if (!route || route.error) return { error: "route_unavailable" };
  return delegate(project.path, { role: "tl", title: "TL 对话", task, context: materials, light: true, expectedProvider: route.provider,
    expectedAccount: route.account ?? "default", brief: "TL 对话，不派工、不改代码" },
  signal, { id: randomUUID(), feature: project.turn, record() {} });
}

export async function respond(p, id, ask = askLead) {
  const db = connect(), row = db.prepare("SELECT * FROM chats WHERE project=? AND id=?").get(p, id);
  if (!row || row.state !== "pending") return;
  try {
    const project = db.prepare("SELECT id,name,path FROM projects WHERE id=?").get(p);
    if (!project || identify(project.path) !== p) return finishChat(p, id, { error: "项目路径已改变，请检查项目设置" });
    project.turn = id;
    const turns = db.prepare("SELECT role,kind,text,ref FROM (SELECT rowid n,* FROM chats WHERE project=? AND at<? AND state='done' " +
      "ORDER BY at DESC, n DESC LIMIT 4) ORDER BY at, n").all(p, row.at).map((m) => (m.role === "user" ? "客户：" : "TL：") +
      (m.kind === "requirement" ? "[已提交需求 " + (m.ref ?? "").slice(0, 8) + "] " + m.text : clip(m.text, m.role === "user" ? 400 : 200)));
    const question = turns.pop()?.replace(/^客户：/, "") ?? "", words = terms(question);
    const repo = await overview(project.path, words), code = codeAccess(db, p) && repo.git;
    const sections = { 项目: project.name + " · " + new Date().toISOString().slice(0, 10), 此前对话: turns.join("\n"), 客户最新消息: question,
      工单: digestTasks(tasksFor(db, project), words) || "暂无", 代码库: repo.git ? repo.text : "不是 Git 仓库" };
    let sources = [], looked = false;
    if (code) {
      const root = await realpath(project.path), set = new Set(repo.tracked), defs = await definitions(root, set, words);
      if (defs.size) {
        const patterns = [...defs.keys()].map(defines), missing = words.filter((w) => !defs.has(w) && /^[A-Za-z_$][\w$]*$/.test(w));
        const found = await lookup(project.path, repo.tracked, { files: [...new Set(defs.values())].slice(0, 4), search: [...defs.keys()],
          expand: (l) => patterns.some((d) => d.test(l)) }, 4000), other = missing.length ? await grep(root, set, missing, 600) : "";
        sources = found.files.map((f) => f.path);
        sections.查阅结果 = lookedUp(found) + (missing.length ? "\n未找到定义：" + missing.join("、") + (other ? "\n" + other : "") : "");
        looked = true;
      } else {
        if (words.length || /代码|实现|功能|文件|模块|结构|架构|code|file/i.test(question)) sections.文件 = listing(repo.tracked.map((path) => ({ path })), 1200);
        const found = words.length ? await grep(root, set, words, 2000) : "";
        if (found) sections.代码检索 = found;
      }
    }
    let output = await ask(project, sections, undefined, instruction(code, looked));
    const wanted = code && !looked && typeof output.answer === "string" ? parseLookup(output.answer) : null;
    if (wanted) {
      const note = "正在查阅代码：" + [...wanted.files, ...wanted.search].slice(0, 4).join("、");
      tx((d) => d.prepare("UPDATE chats SET text=? WHERE project=? AND id=? AND state='pending'").run(note, p, id));
      const found = await lookup(project.path, repo.tracked, wanted), { 文件, 代码检索, ...rest } = sections;
      sources = found.files.map((f) => f.path);
      output = await ask(project, { ...rest, 查阅结果: lookedUp(found) }, undefined, instruction(true, true));
    }
    if (output.error || typeof output.answer !== "string") return finishChat(p, id, { error: problem({ code: output.error }, unfinished) });
    const reply = parseReply(output.answer.replace(/^AGENTDESK_CHAT\s*/i, "").split("\n").filter((l) => !l.trim().startsWith(lookupMarker)).join("\n"));
    if (reply.text && sources.length) reply.text += "\n\n（已查阅：" + sources.join("、") + "）";
    return finishChat(p, id, reply.text ? reply : { error: "模型未返回内容，请重试" });
  } catch {
    return finishChat(p, id, { error: unfinished });
  }
}
if (import.meta.main && process.argv.length === 4) await respond(process.argv[2], process.argv[3]);
