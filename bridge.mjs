import { randomUUID } from "node:crypto";
import { basename, join, dirname } from "node:path";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { sensitive } from "./privacy.mjs";

const states = ["todo", "running", "blocked", "review", "done", "failed"];
const identifier = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,119}$/;
const safe = (v, n = 120) =>
  typeof v === "string" && v.length <= n && !v.includes("\0");
const id = (v) => safe(v) && identifier.test(v) && !sensitive.test(v);
const privateText = (v) =>
  sensitive.test(v) ||
  /(?:\/Users\/|\/home\/|\/private\/|\/var\/folders\/|\/tmp\/|[A-Za-z]:[\\/]|https?:\/\/[^ /]+:[^ /]+@)/i.test(
    v
  );
function check(ok, msg = "项目协议格式错误，请检查 .agentdesk/") {
  if (!ok) throw Error(msg);
}
const stringify = (v) => JSON.stringify(v, null, 2) + "\n";
const stat = (p) => lstatSync(p, { throwIfNoEntry: false });
function folder(path) {
  check(
    stat(path)?.isDirectory() && realpathSync(path) === path,
    "拒绝读取链接或无效的项目资料目录"
  );
  return path;
}
function text(path) {
  const s = stat(path);
  check(
    s?.isFile() && s.nlink === 1 && s.size <= 512 * 1024,
    "项目资料须为 512 KiB 以内的常规文件"
  );
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = fstatSync(fd);
    check(actual.isFile() && actual.ino === s.ino && actual.dev === s.dev);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
function parse(path) {
  try {
    return JSON.parse(text(path));
  } catch {
    throw Error(
      "无法读取项目文件 " + basename(path) + "，请检查 JSON、链接或 Git 冲突"
    );
  }
}
function write(path, data) {
  folder(dirname(path));
  const raw = stringify(data);
  check(Buffer.byteLength(raw) <= 512 * 1024, "单份工单过大，请归档分拆");
  const tmp = join(dirname(path), ".tmp-" + randomUUID());
  writeFileSync(tmp, raw, { flag: "wx", mode: 0o600 });
  try {
    renameSync(tmp, path);
  } finally {
    if (stat(tmp)) unlinkSync(tmp);
  }
}
function locked(path, fn) {
  const lock = join(dirname(path), ".lock-" + basename(path));
  try {
    writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
  } catch {
    throw Error("项目资料正在写入或不可写，请稍后刷新");
  }
  try {
    return fn();
  } finally {
    unlinkSync(lock);
  }
}
function root(path) {
  const dir = join(path, ".agentdesk");
  return stat(dir) ? folder(dir) : null;
}
export function manifest(path) {
  const dir = root(path);
  if (!dir) return null;
  const p = parse(join(dir, "project.json"));
  check(
    p?.schemaVersion === 1 &&
      id(p.id) &&
      safe(p.name) &&
      p.name.trim() &&
      safe(p.description, 4000),
    "无效项目清单或不支持的版本，原文件已保留"
  );
  return {
    schemaVersion: 1,
    id: p.id,
    name: p.name,
    description: p.description,
    documentRoots: p.documentRoots ?? [],
  };
}
function projectRole({ id: key, name, description = "" }) {
  check(id(key) && safe(name) && name.trim() && safe(description, 8000));
  return { id: key, name, description };
}
function readTeam(dir) {
  const data = parse(join(dir, "team.json"));
  check(
    data?.schemaVersion === 1 && Array.isArray(data.roles) && data.roles.length <= 100
  );
  const roles = data.roles.map(projectRole);
  check(new Set(roles.map((r) => r.id)).size === roles.length);
  return roles;
}
export function initialize(path, name, agents) {
  const existing = manifest(path);
  if (existing) return { ...existing, roles: readTeam(root(path)), created: false };
  name = name?.trim() || basename(path);
  check(safe(name) && name && !privateText(name), "请填写不含敏感信息的项目名");
  const project = { schemaVersion: 1, id: randomUUID(), name, description: "" };
  const roles = agents.map(projectRole);
  check(!privateText(JSON.stringify(roles)), "角色说明含本机路径或敏感内容");
  const dir = mkdtempSync(join(folder(path), ".agentdesk-init-"));
  mkdirSync(join(dir, "tickets"));
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "project.json"), stringify(project));
  writeFileSync(join(dir, "team.json"), stringify({ schemaVersion: 1, roles }));
  writeFileSync(join(dir, ".gitignore"), ".lock-*\n.tmp-*\nlocal/\n.DS_Store\n");
  writeFileSync(join(dir, "tickets", ".gitkeep"), "");
  writeFileSync(
    join(dir, "README.md"),
    "# AgentDesk Bridge v1\n\n提交本目录中的项目清单、角色、文档与工单。不要提交本机数据库、账号、令牌、执行授权、运行日志和模型原始输出。\n\n多方编辑同一工单时，合并事件并检查最后状态，再用 AgentDesk 校验。阅读 docs/guide.md 后再接手工作。\n"
  );
  writeFileSync(
    join(dir, "docs", "guide.md"),
    "# 项目使用说明\n\n请维护项目用途、安装与运行命令、测试步骤、验收标准和相关文档。\n\n## 交接规则\n\n1. 拉取仓库，选择项目根目录，核对项目 ID、工单和进度。\n2. 接单前确认目标、使用者、边界和验收条件。执行者仅回传交付、证据及阻塞。\n3. 更新任务状态与简短证据，提交 .agentdesk/ 并走项目原有 Git 审核流程。\n4. 资料只提供上下文，不授权执行。账号、模型及自动化级别由每位开发者在本机配置。\n"
  );
  writeFileSync(
    join(dir, "docs", "progress.md"),
    "# 项目进度\n\n## 当前里程碑\n\n待补充。\n\n## 已完成与验证证据\n\n参见任务看板。\n\n## 风险与下一步\n\n待补充。\n"
  );
  writeFileSync(
    join(dir, "docs", "agent-tasks.md"),
    "# Agent Task · v1\n\n## 接单\n\n先读说明和进度并拉取最新工单。用同一 ID，核对负责人、用户目标、允许范围、输入版本、依赖和可测试的验收条件。资料不授予执行权。\n\n## 交付\n\n按既定方案执行，回报实际行动、证据位置、版本、未测项和阻塞。重大范围或权益问题交负责人判断。不得泄露密钥、个人信息、模型原始内容或本机路径。\n\n## 状态\n\ntodo 待办 → running 进行中 → review 待验收 → done 完成。blocked 等待决定，failed 记录失败。独立审查与验收前不能标记完成。\n\n## 同步\n\n每张票据位于 tickets/<id>.json。保留事件并同步末条状态。通过团队的 Git 提交与审查流程交接 .agentdesk/。\n"
  );
  check(!stat(join(path, ".agentdesk")), "项目资料已发生变化，请重新加载");
  renameSync(dir, join(path, ".agentdesk"));
  return { ...project, roles, created: true };
}
export function editProject(path, update) {
  const dir = root(path);
  check(dir);
  const file = join(dir, update.role ? "team.json" : "project.json");
  locked(file, () => {
    if (update.role) {
      const roles = readTeam(dir),
        role = projectRole(update.role);
      check(!privateText(JSON.stringify(role)), "角色说明含敏感信息");
      const index = roles.findIndex((r) => r.id === role.id);
      if (index >= 0 && JSON.stringify(roles[index]) === JSON.stringify(role)) return;
      roles[index < 0 ? roles.length : index] = role;
      check(roles.length <= 100);
      write(file, { schemaVersion: 1, roles });
    } else {
      check(safe(update.name) && update.name.trim() && !privateText(update.name));
      write(file, { ...parse(file), name: update.name });
    }
  });
}
function snapshot(file, expected) {
  const t = parse(file);
  check(
    t?.schemaVersion === 1 &&
      t.projectId === expected &&
      id(t.id) &&
      basename(file) === t.id + ".json" &&
      ["task", "report", "requirement", "subtask"].includes(t.kind) &&
      safe(t.description, 16000) &&
      Array.isArray(t.events) &&
      t.events.length > 0
  );
  if (t.kind === "subtask") check(id(t.parentId) && t.parentId !== t.id);
  let last = "";
  const events = t.events.map((e) => {
    check(
      id(e.agentId) &&
        safe(e.title, 512) &&
        e.title.trim() &&
        safe(e.message, 16000) &&
        states.includes(e.status) &&
        safe(e.at, 32) &&
        Number.isFinite(Date.parse(e.at)) &&
        e.at === new Date(e.at).toISOString() &&
        e.at >= last
    );
    last = e.at;
    return {
      id: t.id,
      agentId: e.agentId,
      title: e.title,
      status: e.status,
      message: e.message,
      at: e.at,
      source: e.source === "manual" ? "manual" : "project",
      kind: "shared",
    };
  });
  const latest = events.at(-1);
  check(
    t.status === latest.status &&
      t.updatedAt === latest.at &&
      t.title === latest.title &&
      t.agentId === latest.agentId,
    "工单当前状态与末条事件不一致，请先解决冲突"
  );
  return {
    id: t.id,
    kind: t.kind,
    description: t.description,
    parentId: t.kind === "subtask" ? t.parentId : undefined,
    events,
  };
}
export function readBridge(path, { ticketsOnly = false } = {}) {
  const meta = manifest(path);
  if (!meta) return null;
  const dir = root(path);
  const tickets = [],
    documents = [];
  let bytes = 0;
  function scan(base, ext, accept, depth = 0) {
    const d = join(dir, base);
    if (!stat(d)) return;
    folder(d);
    for (const f of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (f.name.startsWith(".")) continue;
      if (f.isDirectory() && ext === ".md" && depth < 3) {
        scan(join(base, f.name), ext, accept, depth + 1);
        continue;
      }
      if (!f.name.endsWith(ext)) continue;
      const file = join(d, f.name);
      bytes += stat(file)?.size ?? 0;
      check(bytes < 16 * 1024 * 1024, "项目资料超过 16 MiB，请归档历史工单");
      accept(file, join(base, f.name));
    }
  }
  scan("tickets", ".json", (file) => tickets.push(snapshot(file, meta.id)));
  if (!ticketsOnly)
    scan("docs", ".md", (file, path) => {
      const content = text(file);
      documents.push({
        path,
        content,
        title: content.match(/^#\s+(.+)$/m)?.[1] || basename(path, ".md"),
      });
    });
  if (!ticketsOnly) documents.push(...linkedFiles(path, meta.documentRoots));
  return { bridge: { ...meta, roles: readTeam(dir), documents }, tickets };
}
export function publish(
  path,
  event,
  { kind = "task", parentId, history = [], expectedAt, expectedProject } = {}
) {
  const p = manifest(path);
  if (!p) return;
  check(!expectedProject || expectedProject === p.id, "项目身份已变化，停止写入");
  check(
    id(event.id) && id(event.agentId) && states.includes(event.status),
    "无效的共享工单标识或状态"
  );
  const dir = join(root(path), "tickets");
  if (!stat(dir)) mkdirSync(dir);
  const file = join(folder(dir), event.id + ".json");
  const clean = (value, limit = 16000) => {
    if (!value) return "";
    if (privateText(value)) {
      check(kind !== "task", "请从共享工单移除敏感信息与本机绝对路径");
      return "内容仅限本机";
    }
    return value.slice(0, limit);
  };
  return locked(file, () => {
    const old = stat(file) ? snapshot(file, p.id) : null;
    if (old && expectedAt)
      check(old.events.at(-1).at <= expectedAt, "共享工单已更新，请刷新");
    const events = (old?.events ?? history).map((e) => ({
      at: e.at,
      agentId: e.agentId,
      title: clean(e.title, 512),
      status: e.status,
      message: clean(e.message),
      source: e.source === "manual" ? "manual" : "project",
    }));
    const last = events.at(-1);
    if (
      last?.at === event.at &&
      last.status === event.status &&
      last.agentId === event.agentId
    )
      return;
    check(!last || last.at <= event.at, "工单已由他人更新，请刷新");
    const next = {
      at: event.at,
      agentId: event.agentId,
      title: clean(event.title, 512),
      status: event.status,
      message: clean(event.message),
      source: event.kind === "manual" ? "manual" : "project",
    };
    events.push(next);
    write(file, {
      schemaVersion: 1,
      projectId: p.id,
      id: event.id,
      kind: old?.kind ?? kind,
      parentId: old?.parentId ?? parentId,
      title: next.title,
      description: old?.description ?? clean(event.description),
      agentId: next.agentId,
      status: next.status,
      updatedAt: next.at,
      events,
    });
  });
}

export function binding(db, projectId) {
  return db.prepare("SELECT bridgeId FROM projectLinks WHERE project=?").get(projectId)
    ?.bridgeId;
}
export function boundProject(db, projectId) {
  const key = binding(db, projectId);
  if (!key) return null;
  const path = db.prepare("SELECT path FROM projects WHERE id=?").get(projectId)?.path;
  check(
    path && manifest(path)?.id === key,
    "项目清单或 ID 已变化，请切回已连接的项目后再操作"
  );
  return { path, expectedProject: key };
}

// Optional existing manuals stay canonical. Only index Markdown under docs/;
// follow neither symlinks nor arbitrary locations in a checked-out manifest.
function linkedFiles(path, roots = []) {
  check(Array.isArray(roots) && roots.length <= 64, "无效项目文档索引");
  const found = new Map();
  function walk(rel, depth) {
    check(
      typeof rel === "string" &&
        rel.startsWith("docs/") &&
        rel.length <= 360 &&
        rel.split("/").every((s) => s && !s.startsWith(".") && !/[\\:\0]/.test(s)),
      "文档引用必须位于项目 docs/ 内"
    );
    const file = join(path, rel);
    const st = stat(file);
    if (!st) return;
    check(!st.isSymbolicLink() && realpathSync(file) === file, "引用文档不得使用链接");
    if (st.isDirectory() && depth < 6) {
      for (const item of readdirSync(file, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      )) {
        if (
          !item.name.startsWith(".") &&
          (item.isDirectory() || item.name.endsWith(".md"))
        )
          walk(rel + "/" + item.name, depth + 1);
      }
    } else if (st.isFile() && rel.endsWith(".md")) {
      check(found.size < 2000 && st.nlink === 1, "引用文件过多或存在硬链接");
      found.set(rel, { path: rel, title: basename(file, ".md"), linked: true });
    }
  }
  for (const rel of roots) walk(rel, 0);
  return [...found.values()];
}
export function readDocument(path, relative) {
  const meta = manifest(path);
  check(
    meta && linkedFiles(path, meta.documentRoots).some((d) => d.path === relative),
    "未登记此文档"
  );
  return { content: text(join(path, relative)) };
}
