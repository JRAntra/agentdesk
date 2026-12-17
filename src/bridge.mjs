// .agentdesk/ project bridge (protocol v2, tickets v1), shared through Git. Its files are data and never run.
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, sensitive, STATUSES } from "./util.mjs";
import { defaultAgents } from "./catalog.mjs";

const LIMIT = 512 * 1024, TOTAL = 16 << 20, STALE = "工单已由他人更新，请刷新";
const safe = (v, n = 120) => typeof v === "string" && v.length <= n && !v.includes("\0");
const named = (v, n) => safe(v, n) && v.trim();
const id = (v) => typeof v === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,119}$/.test(v) && !sensitive.test(v);
const time = (v) => safe(v, 32) && Number.isFinite(Date.parse(v));
const local = (v) =>
  sensitive.test(v) || /(?:\/Users\/|\/home\/|\/private\/|\/var\/folders\/|\/tmp\/|[A-Za-z]:[\\/]|https?:\/\/[^ /]+:[^ /]+@)/i.test(v);
function check(ok, message = "项目协议格式错误，请检查 .agentdesk/") {
  if (!ok) throw Error(message);
}
const json = (v) => JSON.stringify(v, null, 2) + "\n";
const stat = (p) => lstatSync(p, { throwIfNoEntry: false });
const folder = (p) => (check(stat(p)?.isDirectory() && realpathSync(p) === p, "资料目录无效或为链接"), p);
const list = (d) =>
  readdirSync(folder(d), { withFileTypes: true }).filter((f) => f.name[0] !== ".").sort((a, b) => a.name.localeCompare(b.name));
const root = (path) => (stat(join(path, ".agentdesk")) ? folder(join(path, ".agentdesk")) : null);

function text(path) {
  const s = stat(path);
  check(s?.isFile() && s.nlink === 1 && s.size <= LIMIT, "资料须为 512 KiB 内的常规文件");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const a = fstatSync(fd);
    check(a.isFile() && a.ino === s.ino && a.dev === s.dev);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
function parse(path) {
  try { return JSON.parse(text(path)); } catch { throw Error("无法读取 " + basename(path) + "，请检查 JSON、链接或 Git 冲突"); }
}
function write(path, data) {
  const raw = json(data), tmp = join(folder(dirname(path)), ".tmp-" + randomUUID());
  check(Buffer.byteLength(raw) <= LIMIT, "工单过大，请归档分拆");
  writeFileSync(tmp, raw, { flag: "wx", mode: 0o600 });
  try { renameSync(tmp, path); } finally { if (stat(tmp)) unlinkSync(tmp); }
}
function locked(path, fn) {
  const lock = join(dirname(path), ".lock-" + basename(path));
  try { writeFileSync(lock, "", { flag: "wx", mode: 0o600 }); } catch { throw Error("资料正在写入或不可写，请稍后刷新"); }
  try { return fn(); } finally { unlinkSync(lock); }
}
function open(path, expected) {
  const d = root(path), p = d && parse(join(d, "project.json"));
  if (!d) return [];
  check([1, 2].includes(p?.schemaVersion) && id(p.id) && named(p.name) && safe(p.description, 4000), "项目清单无效或版本不支持");
  check(!expected || expected === p.id, "项目身份已变化，停止写入");
  return [{ schemaVersion: p.schemaVersion, id: p.id, name: p.name, description: p.description, documentRoots: p.documentRoots ?? [] }, d];
}
export const manifest = (path) => open(path)[0] ?? null;
function role({ id: key, name, description = "" }) {
  check(id(key) && named(name) && safe(description, 8000));
  return { id: key, name, description };
}
function team(d) {
  const t = parse(join(d, "team.json"));
  check([1, 2].includes(t?.schemaVersion) && Array.isArray(t.roles) && t.roles.length <= 100);
  const roles = t.roles.map(role);
  check(new Set(roles.map((r) => r.id)).size === roles.length);
  return roles;
}

const starter = {
  "README.md": "# AgentDesk Bridge v2\n\n提交本目录中的项目清单、角色、文档与工单。不要提交本机数据库、账号、令牌、执行授权、运行日志和模型原始输出。多方编辑同一工单时，合并事件并检查最后状态后再校验。\n",
  "docs/guide.md": "# 项目使用说明\n\n维护项目用途、运行与测试命令、验收标准和相关文档。\n\n## 交接\n\n1. 拉取仓库，核对项目 ID、工单和进度。\n2. 接单前确认目标、边界和验收条件。执行者只回传交付、证据及阻塞。\n3. 更新状态与简短证据，按项目原有 Git 流程提交 .agentdesk/。\n4. 资料不授权执行。账号、模型及自动化级别由每位开发者在本机配置。\n",
  "docs/progress.md": "# 项目进度\n\n## 当前里程碑\n\n待补充。\n\n## 风险与下一步\n\n待补充。\n",
  "docs/agent-tasks.md": "# Agent Task · v1\n\n状态：todo → running → review → done；blocked 等待决定，failed 记录失败。独立审查与验收前不能标记完成。每张工单位于 tickets/<id>.json，保留事件并同步末条状态。不得写入密钥、个人信息、模型原始内容或本机路径。\n",
  ".gitignore": ".lock-*\n.tmp-*\nlocal/\n.DS_Store\n",
  "governance.yaml": "# AgentDesk Bridge v2. Optional numeric ceilings, one key per line.\n" +
    "# Local permissions and stricter limits always take precedence.\n# maxCalls: 60\n# maxMinutes: 90\n# maxRepairs: 5\n",
};
export function initialize(path, name, agents) {
  const [p, d] = open(path);
  if (p) return { ...p, roles: team(d), created: false };
  name = name?.trim() || basename(path);
  check(named(name) && !local(name), "请填写不含敏感信息的项目名");
  const project = { schemaVersion: 2, id: randomUUID(), name, description: "" }, roles = agents.map(role);
  check(!local(JSON.stringify(roles)), "角色说明含敏感信息");
  const tmp = mkdtempSync(join(folder(path), ".agentdesk-init-"));
  const files = { ...starter, "project.json": json(project), "team.json": json({ schemaVersion: 2, roles }) };
  for (const s of ["tickets", ...sections]) files[s + "/.gitkeep"] = "";
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, file)), { recursive: true });
    writeFileSync(join(tmp, file), body);
  }
  check(!stat(join(path, ".agentdesk")), "项目资料已变化，请重新加载");
  renameSync(tmp, join(path, ".agentdesk"));
  return { ...project, roles, created: true };
}
export function editProject(path, { name, role: edit }) {
  const d = root(path);
  check(d);
  const file = join(d, edit ? "team.json" : "project.json");
  locked(file, () => {
    if (!edit) {
      check(named(name) && !local(name));
      return write(file, { ...parse(file), name });
    }
    const roles = team(d), next = role(edit), i = roles.findIndex((r) => r.id === next.id);
    check(!local(JSON.stringify(next)), "角色说明含敏感信息");
    if (JSON.stringify(roles[i]) === JSON.stringify(next)) return;
    roles[i < 0 ? roles.length : i] = next;
    check(roles.length <= 100);
    write(file, { schemaVersion: parse(file).schemaVersion, roles });
  });
}

function ticket(file, projectId) {
  const t = parse(file);
  check(t?.schemaVersion === 1 && t.projectId === projectId && id(t.id) && basename(file) === t.id + ".json" &&
    ["task", "report", "requirement", "subtask"].includes(t.kind) && safe(t.description, 16000) && Array.isArray(t.events) &&
    t.events.length > 0 && (t.kind !== "subtask" || (id(t.parentId) && t.parentId !== t.id)));
  let last = "";
  const events = t.events.map(({ agentId, title, status, message, at, source, priority }) => {
    check(priority === undefined || ["", "P0", "P1", "P2", "P3"].includes(priority), "未知优先级");
    check(id(agentId) && named(title, 512) && safe(message, 16000) && STATUSES.includes(status) && time(at) &&
      at === new Date(at).toISOString() && at >= last);
    last = at;
    return { id: t.id, agentId, title, status, message, at, ...(priority !== undefined && { priority }), source: source === "manual" ? "manual" : "project", kind: "shared" };
  });
  const z = events.at(-1);
  check(t.status === z.status && t.updatedAt === z.at && t.title === z.title && t.agentId === z.agentId,
    "工单状态与末条事件不一致，请先解决冲突");
  // Shared edits may have the same timestamp. This version never goes into the ticket.
  return { id: t.id, kind: t.kind, description: t.description, parentId: t.kind === "subtask" ? t.parentId : undefined,
    version: digest(JSON.stringify(t)), events };
}
export function readBridge(path, { ticketsOnly = false } = {}) {
  const [p, d] = open(path);
  if (!p) return null;
  const tickets = [], documents = [];
  let bytes = 0;
  const scan = (rel, ext, accept, depth) => {
    if (stat(join(d, rel))) for (const f of list(join(d, rel))) {
      const sub = join(rel, f.name);
      if (f.isDirectory() && depth < 3) scan(sub, ext, accept, depth + 1);
      else if (f.name.endsWith(ext)) {
        check((bytes += stat(join(d, sub))?.size ?? 0) < TOTAL, "项目资料超过 16 MiB，请归档旧工单");
        accept(join(d, sub), sub);
      }
    }
  };
  scan("tickets", ".json", (file) => tickets.push(ticket(file, p.id)), 3);
  if (!ticketsOnly) {
    scan("docs", ".md", (file, rel) => documents.push({ path: rel, title: text(file).match(/^#\s+(.+)$/m)?.[1] || basename(rel, ".md") }), 0);
    documents.push(...linkedFiles(path, p.documentRoots));
  }
  return { bridge: { ...p, roles: team(d), documents }, tickets };
}
export function readDocument(path, relative, linked) {
  const [p, d] = open(path);
  check(p, "项目未连接");
  check(linked ? linkedFiles(path, p.documentRoots).some((doc) => doc.path === relative) : typeof relative === "string" &&
    /^docs\/[^\0]+\.md$/.test(relative) && !relative.split("/").some((s) => !s || s[0] === "."), "未登记此文档");
  return { content: text(linked ? join(path, relative) : join(folder(join(d, "docs")), relative.slice(5))) };
}
function linkedFiles(path, roots) {
  check(Array.isArray(roots) && roots.length <= 64, "无效项目文档索引");
  const found = new Map();
  const walk = (rel, depth) => {
    check(typeof rel === "string" && rel.startsWith("docs/") && rel.length <= 360 &&
      rel.split("/").every((s) => s && s[0] !== "." && !/[\\:\0]/.test(s)), "文档须位于项目 docs/ 内");
    const file = join(path, rel), s = stat(file);
    if (!s) return;
    check(!s.isSymbolicLink() && realpathSync(file) === file, "引用文档不得为链接");
    if (s.isDirectory() && depth < 6) {
      for (const f of list(file)) if (f.isDirectory() || f.name.endsWith(".md")) walk(rel + "/" + f.name, depth + 1);
    } else if (s.isFile() && rel.endsWith(".md")) {
      check(found.size < 2000 && s.nlink === 1, "引用文档过多或含硬链接");
      found.set(rel, { path: rel, title: basename(rel, ".md"), linked: true });
    }
  };
  for (const rel of roots) walk(rel, 0);
  return [...found.values()];
}

export function publish(path, event, { kind = "task", parentId, history = [], expectedAt, expectedProject, expectedTicket } = {}) {
  const [p, d] = open(path, expectedProject), dir = d && join(d, "tickets");
  if (!p) return;
  check(id(event.id) && id(event.agentId) && STATUSES.includes(event.status), "工单标识或状态无效");
  if (!stat(dir)) mkdirSync(dir);
  const file = join(folder(dir), event.id + ".json");
  const scrub = (v, limit = 16000) => {
    if (!v || !local(v)) return v ? v.slice(0, limit) : "";
    check(kind !== "task", "请从共享工单移除敏感信息与本机路径");
    return "内容仅限本机";
  };
  const entry = ({ at, agentId, title, status, message, priority }, manual) => {
    check(priority === undefined || ["", "P0", "P1", "P2", "P3"].includes(priority), "未知优先级");
    return { at, agentId, title: scrub(title, 512), status, message: scrub(message), ...(priority !== undefined && { priority }), source: manual ? "manual" : "project" };
  };
  locked(file, () => {
    const old = stat(file) && ticket(file, p.id);
    check(expectedTicket === undefined || (old?.version ?? null) === expectedTicket, STALE);
    check(kind !== "report" || !["requirement", "subtask"].includes(old?.kind), "自动任务只能通过调度器更新");
    check(!old || !expectedAt || old.events.at(-1).at <= expectedAt, STALE);
    const events = (old?.events ?? history).map((e) => entry(e, e.source === "manual")), last = events.at(-1);
    if (last?.at === event.at && last.status === event.status && last.agentId === event.agentId && last.priority === event.priority) return;
    check(!last || last.at <= event.at, STALE);
    const next = entry(event, event.kind === "manual"), { title, agentId, status, at } = next;
    write(file, { schemaVersion: 1, projectId: p.id, id: event.id, kind: old?.kind ?? kind, parentId: old?.parentId ?? parentId, title,
      description: old?.description ?? scrub(event.description), agentId, status, updatedAt: at, events: [...events, next] });
  });
}

// Removing a task takes its own files and nothing else: tickets/<id>.json and checkpoints/<id>.json. Each file is first moved to a
// hidden .tmp- name (skipped by readers and by .gitignore), so the removal can still be undone. commit() deletes the staged files
// once the database has committed; rollback() puts them back. A failure while staging puts back what was already moved.
export function stageRemoval(path, ids, { expectedProject, expectedAt = {}, versions } = {}) {
  const [p, d] = open(path, expectedProject), staged = [];
  const rollback = () => {
    for (const [file, tmp] of staged.splice(0).reverse()) try { if (!stat(file)) renameSync(tmp, file); } catch {}
  };
  const commit = () => {
    for (const [, tmp] of staged.splice(0)) try { unlinkSync(tmp); } catch {}
  };
  if (!p) return { commit, rollback };
  try {
    for (const key of new Set(ids)) {
      if (!id(key)) continue;
      if (versions?.get(key)) check(stat(join(d, "tickets", key + ".json")), STALE);
      for (const part of ["tickets", "checkpoints"]) {
        const dir = join(d, part), file = join(dir, key + ".json");
        if (!stat(dir)) continue;
        folder(dir);
        if (!stat(file)) continue;
        locked(file, () => {
          if (part === "tickets") {
            const t = ticket(file, p.id);
            if (versions) check(versions.get(key) === t.version, STALE);
            check(!expectedAt[key] || t.events.at(-1).at <= expectedAt[key], STALE);
          } else envelope(file, p.id, part);
          const tmp = join(dir, ".tmp-" + randomUUID());
          renameSync(file, tmp);
          staged.push([file, tmp]);
        });
      }
    }
  } catch (e) {
    rollback();
    throw e;
  }
  return { commit, rollback };
}

export const binding = (db, project) => db.prepare("SELECT bridgeId FROM projectLinks WHERE project=?").get(project)?.bridgeId;
export function boundProject(db, project) {
  const key = binding(db, project), path = key && db.prepare("SELECT path FROM projects WHERE id=?").get(project)?.path;
  if (!key) return null;
  check(path && manifest(path)?.id === key, "项目清单或 ID 已变化，请切回已连接的项目");
  return { path, expectedProject: key };
}

export const limitKeys = ("featureTokens projectTokens bugTokens agentTokens requestTokens maxCalls maxMinutes maxRepairs maxBugFixes " +
  "maxNoProgress maxDisputes maxArbitrations maxPostFix maxReviews maxApiRetries maxDesigns maxUSD").split(" ");
export function readLimits(path) {
  const [p, d] = open(path), file = p?.schemaVersion === 2 && join(d, "governance.yaml"), limits = {};
  for (const line of file && stat(file) ? text(file).split(/\r?\n/) : []) {
    const item = line.replace(/(?:^|\s+)#.*$/, "").trimEnd();
    if (!item.trim()) continue;
    const [, key, raw] = /^([a-zA-Z]+):\s+([0-9]+(?:\.[0-9]+)?)$/.exec(item) ?? [], value = Number(raw);
    check(limitKeys.includes(key) && !Object.hasOwn(limits, key) && value > 0 && value <= Number.MAX_SAFE_INTEGER &&
      (key === "maxUSD" || Number.isInteger(value)), "governance.yaml 只接受已知、不重复的正数上限");
    limits[key] = value;
  }
  return limits;
}

const num = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);
const tag = (v) => (id(v) ? v : "");
const hash = (v) => (typeof v === "string" && /^[a-f0-9]{7,64}$/i.test(v) ? v : "");
const short = (v) => (safe(v, 512) && !local(v) && !/[\r\n]/.test(v) ? v : "内容仅限本机");
const shapes = {
  requirements: { version: num, locked: (v) => v === true, base: hash,
    acceptanceCount: (v, e) => (Array.isArray(e.acceptance) ? e.acceptance.length : num(v)) },
  bugs: { id: tag, kind: tag, status: tag, fingerprint: hash, codeVersion: hash, retryCount: num, noProgressCount: num,
    requirementVersion: num, arbitrationCount: num },
  decisions: { id: tag, bugId: tag, decision: tag, codeVersion: hash },
  checkpoints: { phase: tag, delivery: (v) => short(v || ""), title: short, repairs: num, codeVersion: hash },
};
const sections = Object.keys(shapes);
function summary(part, value) {
  const fit = (e) => {
    check(e && typeof e === "object" && !Array.isArray(e));
    return Object.fromEntries(Object.entries(shapes[part]).map(([k, f]) => [k, f(e[k], e)]));
  };
  if (part === "checkpoints") return fit(value);
  check(Array.isArray(value) && value.length <= 500);
  return value.map((e) => fit(e));
}
function envelope(file, projectId, part) {
  const r = parse(file);
  check(r?.schemaVersion === 2 && r.projectId === projectId && id(r.id) && basename(file) === r.id + ".json" && r.section === part &&
    time(r.updatedAt), "治理摘要的项目、文件名或版本不符");
  return { id: r.id, updatedAt: r.updatedAt, data: summary(part, r.data) };
}
export function shareFlow(path, flow, expectedProject) {
  const [p, d] = open(path, expectedProject);
  if (p?.schemaVersion !== 2) return;
  check(id(flow.id));
  const updatedAt = new Date(flow.updatedAt ?? Date.now()).toISOString();
  const files = sections.map((part) => [part, join(folder(join(d, part)), flow.id + ".json")]);
  locked(files.at(-1)[1], () => {
    const pending = [];
    for (const [part, file] of files) {
      const old = stat(file) && envelope(file, p.id, part);
      check(!old || Date.parse(old.updatedAt) <= Date.parse(updatedAt), "已有较新的治理记录，请刷新");
      const data = summary(part, part === "checkpoints" ? flow : flow[part] ?? []);
      if (old ? part !== "checkpoints" && JSON.stringify(old.data) === JSON.stringify(data) : Array.isArray(data) && !data.length) continue;
      pending.push([file, { schemaVersion: 2, projectId: p.id, id: flow.id, section: part, updatedAt, data }]);
    }
    for (const [file, data] of pending) write(file, data);
  });
}
export function readSharedFlows(path) {
  const [p, d] = open(path), flows = new Map();
  if (p?.schemaVersion !== 2) return [];
  let total = 0;
  for (const part of sections) {
    if (stat(join(d, part))) for (const name of readdirSync(folder(join(d, part))).sort()) {
      if (name[0] === "." || !name.endsWith(".json")) continue;
      check((total += stat(join(d, part, name))?.size ?? 0) <= TOTAL && flows.size <= 5000, "治理摘要过大，请归档");
      const row = envelope(join(d, part, name), p.id, part);
      const item = flows.get(row.id) ?? { id: row.id, shared: true, requirements: [], bugs: [], decisions: [], backlog: [], history: [] };
      if (part === "checkpoints") Object.assign(item, row.data, { updatedAt: row.updatedAt });
      else item[part] = row.data;
      flows.set(row.id, item);
    }
  }
  return [...flows.values()].filter((f) => f.updatedAt);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd = "validate", dir = ".", name] = process.argv.slice(2);
  try {
    check(["init", "validate"].includes(cmd), "Usage: npm run bridge -- init|validate <path> [name]");
    const path = realpathSync(resolve(dir));
    if (cmd === "init") initialize(path, name, defaultAgents);
    readLimits(path);
    const flows = readSharedFlows(path), { bridge: b, tickets } = readBridge(path) ?? {};
    check(b, "No .agentdesk/ project. Run init.");
    console.log(JSON.stringify({ schemaVersion: b.schemaVersion, id: b.id, name: b.name, documents: b.documents.length, flows: flows.length,
      tickets: tickets.length, roles: b.roles.length }));
  } catch (error) {
    console.error(error.code ? "Cannot access the project folder" : error.message);
    process.exitCode = 1;
  }
}
