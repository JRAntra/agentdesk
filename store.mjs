import {initGovernance,saveGovernance,snapshotGovernance,accept,readFlow,syncFlow} from './governance.mjs';
import {cancelFeature} from './queue.mjs';
import {upgradeV3} from './roles.mjs';
import {validateCompletion} from './quality.mjs';
import {verifyWorkspace} from './executor.mjs';
import {
  initialize,
  readDocument,
  readBridge,
  publish,
  editProject,
  boundProject,
  binding,
} from "./bridge.mjs";
import {
  accountStatus,
  addAccount,
  assertAccount,
  listAccounts,
  loginAccount,
} from "./accounts.mjs";
import { validate, policyFor } from "./policy.mjs";
import { kick as startWorker } from "./worker.mjs";
import { initQueue, attachRequirements, enqueue, kickFailed } from "./queue.mjs";
import { sensitive, projectId as identify } from "./events.mjs";
import { advise, check as checkSetup, runStep } from "./setup.mjs";
import { cloneRepo, inspectFolder, listRepos } from "./repos.mjs";
import { sweepRuns } from "./executor.mjs";
import {
  initChat,
  chatFor,
  sendChat,
  noteRequirement,
  clearChat,
  kickChat,
  finishChat,
  codeAccess,
  setCodeAccess,
} from "./chat.mjs";
import { catalog, resolveRoute, routingKey } from "./catalog.mjs";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isEffort, optionalEffort } from "./effort.mjs";
import { defaultAgents, upgradeRoster, consolidate } from "./roles.mjs";

const home =
  process.env.AGENT_DESK_HOME ||
  join(homedir(), "Library", "Application Support", "AgentDesk");
const statuses = new Set(["todo", "running", "blocked", "review", "done", "failed"]);
const chunkSize = 64 * 1024;
let database;

function field(value, max, required = true) {
  if (!required && value == null) return "";
  if (typeof value !== "string" || value.length > max || (required && !value.trim()))
    throw new Error("请检查必填项和输入长度");
  return value.trim();
}

function addProject(db, { name, path, projectId, template = "default" }) {
  if (!["default", "empty", "copy"].includes(template)) throw new Error("未知模板");
  try {
    if (!isAbsolute(path)) throw new Error();
    path = realpathSync(path);
    if (!statSync(path).isDirectory()) throw new Error();
  } catch {
    throw new Error("请提供可访问的绝对目录路径");
  }
  const id = createHash("sha256").update(path).digest("hex").slice(0, 20);
  if (db.prepare("SELECT 1 FROM projects WHERE id=?").get(id))
    throw new Error("项目目录已注册");
  let roles = typeof defaultAgents === "function" ? defaultAgents() : defaultAgents;
  if (template === "copy") {
    const origin = db
      .prepare("SELECT agents FROM projects WHERE id=?")
      .get(field(projectId, 20));
    if (!origin) throw new Error("来源项目不存在");
    roles = JSON.parse(origin.agents);
  }
  roles = template === "empty" ? [] : roles;
  const meta = initialize(path, name, roles);
  if (!meta.created) {
    const defaults = new Map(defaultAgents.map((a) => [a.id, a]));
    roles = meta.roles.map((r) => ({
      ...(defaults.get(r.id) ?? { provider: "", model: "" }),
      ...r,
    }));
  }
  roles=upgradeV3(roles);
  db.prepare("INSERT INTO projectLinks VALUES(?,?)").run(id, meta.id);
  db.prepare("INSERT INTO projects VALUES(?,?,?,?)").run(
    id,
    field(meta.name, 120),
    path,
    JSON.stringify(roles)
  );
  return id;
}

export function connect() {
  if (database) return database;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, "desk.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT,path TEXT UNIQUE,agents TEXT);
      CREATE TABLE IF NOT EXISTS projectLinks(project TEXT PRIMARY KEY,bridgeId TEXT);
      CREATE TABLE IF NOT EXISTS changes(project TEXT, task TEXT, data TEXT);
      CREATE INDEX IF NOT EXISTS by_project ON changes(project);`);
    initGovernance(db);
    initQueue(db);
    initChat(db);
    let root;
    if (process.env.AGENT_DESK_SAMPLE_ROOT) {
      try {
        const dir = realpathSync(process.env.AGENT_DESK_SAMPLE_ROOT);
        if (statSync(dir).isDirectory()) root = dir;
      } catch {
        /* A disconnected volume should not hide other projects. */
      }
    }
    if (root) {
      if (!db.prepare("SELECT 1 FROM projects LIMIT 1").get())
        addProject(db, { name: "Sample", path: root });
      db.exec(
        "CREATE TABLE IF NOT EXISTS roster_migrations(project TEXT, version INTEGER, PRIMARY KEY(project,version))"
      );
      const current = db
        .prepare("SELECT id,agents FROM projects WHERE path=?")
        .get(root);
      if (
        current &&
        db
          .prepare("INSERT OR IGNORE INTO roster_migrations VALUES(?,2)")
          .run(current.id).changes
      ) {
        const upgraded = upgradeRoster(JSON.parse(current.agents));
        db.prepare("UPDATE projects SET agents=? WHERE id=?").run(
          JSON.stringify(upgraded),
          current.id
        );
      }
      if (
        current &&
        db
          .prepare("INSERT OR IGNORE INTO roster_migrations VALUES(?,3)")
          .run(current.id).changes
      ) {
        const { agents } = db
          .prepare("SELECT agents FROM projects WHERE id=?")
          .get(current.id);
        db.prepare("UPDATE projects SET agents=? WHERE id=?").run(
          JSON.stringify(consolidate(JSON.parse(agents))),
          current.id
        );
      }
    }
    db.exec("CREATE TABLE IF NOT EXISTS roster_migrations(project TEXT, version INTEGER, PRIMARY KEY(project,version))");
    for(const row of db.prepare("SELECT id,agents FROM projects").all()){
      if(db.prepare("INSERT OR IGNORE INTO roster_migrations VALUES(?,4)").run(row.id).changes)
        db.prepare("UPDATE projects SET agents=? WHERE id=?").run(JSON.stringify(upgradeV3(JSON.parse(row.agents))),row.id);
    }
    db.exec("COMMIT");
    database = db;
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function* linesOf(fd) {
  const { size } = fstatSync(fd);
  const chunk = Buffer.allocUnsafe(chunkSize);
  const line = Buffer.allocUnsafe(chunkSize);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0;
  function decode() {
    try {
      return decoder.decode(line.subarray(0, length));
    } catch {
      return "";
    }
  }
  for (let offset = 0; offset < size;) {
    const count = readSync(fd, chunk, 0, Math.min(size - offset, chunkSize), offset);
    if (!count) throw new Error("读取日志时文件已改变");
    offset += count;
    const bytes = chunk.subarray(0, count);
    for (let start = 0; start < count;) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? count : newline;
      if (length + end - start <= line.length) bytes.copy(line, length, start, end);
      length += end - start;
      if (newline < 0) break;
      if (length && length <= line.length) yield decode();
      length = 0;
      start = end + 1;
    }
  }
  if (length && length <= line.length) yield decode();
}

function* journal(projectId) {
  let fd;
  try {
    fd = openSync(join(home, "events", projectId + ".jsonl"), "r");
    for (const line of linesOf(fd)) {
      try {
        const row = JSON.parse(line);
        if (
          !["bridge", "report"].includes(row.source) ||
          !statuses.has(row.status) ||
          typeof row.at !== "string" ||
          !Number.isFinite(Date.parse(row.at))
        )
          continue;
        yield {
          id: field(row.id, 256),
          title: field(row.title, 1024),
          agentId: field(row.agentId, 128),
          source: row.source,
          status: row.status,
          at: new Date(row.at).toISOString(),
          message: field(row.message, 32768, false),
          model: field(row.model, 256, false) || undefined,
          effort: isEffort(row.effort) ? row.effort : undefined,
          requestedEffort: isEffort(row.requestedEffort)
            ? row.requestedEffort
            : undefined,
          provider: field(row.provider, 128, false) || undefined,
          kind: field(row.kind, 128, false) || undefined,
          tokens: Number.isFinite(row.tokens) ? row.tokens : undefined,
          durationMs: Number.isFinite(row.durationMs) ? row.durationMs : undefined,
        };
      } catch {
        /* An incomplete or invalid record must not hide other tasks. */
      }
    }
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw new Error("无法读取项目事件");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function* records(db, projectId, tickets) {
  const seen = new Map();
  function note(row) {
    if (!seen.has(row.id)) seen.set(row.id, new Set());
    seen.get(row.id).add(row.at);
    return row;
  }
  for (const row of journal(projectId)) yield note(row);
  for (const { data } of db
    .prepare("SELECT data FROM changes WHERE project=? ORDER BY rowid")
    .iterate(projectId)) {
    const row = JSON.parse(data);
    row.manual = row.source !== "queue" || row.kind === "manual";
    yield note(row);
  }
  for (const ticket of tickets)
    for (const e of ticket.events) {
      if (!seen.get(ticket.id)?.has(e.at))
        yield { ...e, description: ticket.description };
    }
}

function tasksFor(db, projectId, pendingOnly, tickets = []) {
  const tasks = new Map();
  for (const row of records(db, projectId, tickets)) {
    let task = tasks.get(row.id);
    if (!task) {
      task = { id: row.id, events: [], description: "" };
      tasks.set(row.id, task);
    }
    if (row.description) task.description = row.description;
    if (pendingOnly) {
      if (!task.updatedAt || row.at >= task.updatedAt) {
        Object.assign(task, {
          title: row.title,
          status: row.status,
          agentId: row.agentId,
          updatedAt: row.at,
        });
      }
    } else task.events.push(row);
  }
  if (!pendingOnly)
    for (const task of tasks.values()) {
      task.events.sort((a, b) => a.at.localeCompare(b.at));
      task.createdAt = task.events[0].at;
      let index = 0;
      for (const {
        id,
        title,
        agentId,
        source,
        description,
        provider,
        manual,
        ...event
      } of task.events) {
        if (task.agentId !== agentId || (provider && provider !== task.provider)) {
          delete task.model;
          delete task.provider;
        }
        Object.assign(task, {
          title,
          agentId,
          source,
          updatedAt: event.at,
          status: event.status,
        });
        if (description) task.description = description;
        if (!manual && provider) task.provider = provider;
        if (manual) delete event.model;
        else if (event.model) task.model = event.model;
        task.events[index++] = {
          title,
          ...event,
          agentId,
          source: manual ? "manual" : source,
          provider: manual ? undefined : provider,
        };
      }
    }
  if (!pendingOnly) {
    attachRequirements(db, projectId, tasks);
    for (const ticket of tickets) {
      const task = tasks.get(ticket.id);
      if (!task) continue;
      task.shared = true;
      if (!task.description) task.description = ticket.description;
      if (ticket.kind === "requirement") {
        task.isRequirement = true;
        task.children ??= [];
      }
      if (ticket.parentId) {
        task.parentId = ticket.parentId;
        const parent = tasks.get(ticket.parentId);
        if (parent) {
          parent.children ??= [];
          if (!parent.children.includes(ticket.id)) parent.children.push(ticket.id);
        }
      }
    }
  }
  return [...tasks.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function execute(db, action, payload, dispatch) {
  let { projectId } = payload;
  if (action === "addProject") projectId = addProject(db, payload);
  const projects = db.prepare("SELECT id,name,path FROM projects ORDER BY rowid").all();
  if (action === "snapshot" && projectId == null) {
    if (!projects.length) return { projects, project: null, tasks: [], chat: [], codeAccess: false };
    projectId = projects[0].id;
  }
  const selected = projects.find((p) => p.id === projectId);
  if (!selected) throw new Error("项目不存在");
  const agents = JSON.parse(
    db.prepare("SELECT agents FROM projects WHERE id=?").get(projectId).agents
  );
  if (action === "connectBridge" && !binding(db, projectId)) {
    const meta = initialize(selected.path, selected.name, agents);
    db.prepare("INSERT INTO projectLinks VALUES(?,?)").run(projectId, meta.id);
  }
  if (action === "readDocument") {
    const bound = boundProject(db, projectId);
    if (!bound) throw Error("项目未连接");
    return readDocument(bound.path, payload.path);
  }
  let bridge,
    tickets = [],
    link;
  function refresh() {
    link = boundProject(db, projectId);
    if (link) {
      ({ bridge, tickets } = readBridge(link.path, {
        ticketsOnly: action === "pending",
      }));
      selected.name = bridge.name;
    }
  }
  try {
    refresh();
  } catch (e) {
    if (action !== "snapshot") throw e;
    bridge = {
      warning: "项目资料暂不可用，请检查清单、文件权限、项目路径或 Git 冲突。",
      documents: [],
      roles: [],
    };
  }
  let tasks = tasksFor(db, projectId, action === "pending", tickets);
  function saveRow(row, old) {
    if (link) {
      if (old?.shared && (old.isRequirement || old.parentId) && !old.localExecution)
        throw Error("别处执行的需求只读，请由原执行者验收");
      publish(link.path, row, {
        expectedProject: link.expectedProject,
        expectedAt: old?.updatedAt,
        history: old?.events ?? [],
      });
    } else {
      db.prepare("INSERT INTO changes VALUES(?,?,?)").run(
        projectId,
        row.id,
        JSON.stringify(row)
      );
    }
  }
  switch (action) {
    case "pending":
      return tasks
        .filter((t) => t.status === "todo")
        .map(({ id, title, description, agentId, updatedAt }) => ({
          id,
          title,
          description,
          agentId,
          updatedAt,
        }));
    case "shareHistory": {
      if (payload.confirmed !== true || !link) throw Error("请先连接并确认分享");
      for (const task of tasks.filter((t) => !t.shared)) {
        const auto = task.isRequirement || task.parentId;
        const events = task.events.map((e) => ({
          ...e,
          message: auto ? "状态更新 · " + e.status : e.message,
        }));
        publish(
          link.path,
          { ...events.at(-1), id: task.id, description: auto ? "" : task.description },
          {
            expectedProject: link.expectedProject,
            history: events.slice(0, -1),
            kind: task.parentId
              ? "subtask"
              : task.isRequirement
                ? "requirement"
                : "report",
            parentId: task.parentId,
          }
        );
      }
      break;
    }
    case "connectBridge":
    case "snapshot":
    case "addProject":
      break;
    case "updateProject":
      selected.name = field(payload.name, 120);
      if (link) editProject(link.path, { name: selected.name });
      db.prepare("UPDATE projects SET name=? WHERE id=?").run(selected.name, projectId);
      break;
    case "saveGovernance":saveGovernance(db,projectId,payload.config);break;
    case "cancelFeature":cancelFeature(db,projectId,payload.taskId);break;
    case "saveAutomation": {
      const policy = validate(payload.automation, payload.confirmed);
      if (policy.image && !policy.image.startsWith("agentdesk-test/" + projectId + ":"))
        throw new Error("测试镜像不属于当前项目，请用「辅助配置」重新构建");
      db.prepare("INSERT OR REPLACE INTO automation VALUES(?,?)").run(
        projectId,
        JSON.stringify(policy)
      );
      break;
    }
    case "saveAgent": {
      const a = payload.agent || {};
      if (
        typeof a.id !== "string" ||
        sensitive.test(a.id) ||
        !/^[a-zA-Z0-9_.:-]{1,120}$/.test(a.id)
      )
        throw new Error("成员 ID 格式无效");
      const agent = {
        id: field(a.id, 128),
        name: field(a.name, 120),
        model: field(a.model, 256),
        ...(optionalEffort(a.effort) ? { effort: a.effort } : {}),
        provider: field(a.provider, 128),
        description: field(a.description, 8000, false),
      };
      if (a.account !== undefined && a.account !== "default") {
        // A saved display-only role may have a custom model label.
        // Dispatch still requires resolveRoute and explicit approval below.
        const provider = catalog.find((m) => m.provider === agent.provider)?.cli;
        assertAccount(a.account, provider);
        agent.account = a.account;
      }
      const index = agents.findIndex((item) => item.id === agent.id);
      if (!payload.syncDispatch && agents[index]?.dispatchVersion === 1) {
        if (routingKey(agent) !== routingKey(agents[index]))
          throw new Error("请通过派工设置修改已接入的成员");
        agent.dispatchVersion = 1;
      }
      if (payload.syncDispatch) {
        resolveRoute(agent);
        agent.dispatchVersion = 1;
        const actual = index < 0 ? null : routingKey(agents[index]);
        if (payload.expectedRoute !== actual)
          throw new Error("派工设置已更新，请关闭后重新打开成员设置");
      }
      if (
        link &&
        (index < 0 ||
          agent.name !== agents[index].name ||
          agent.description !== agents[index].description)
      )
        editProject(link.path, { role: agent });
      agents[index < 0 ? agents.length : index] = agent;
      db.prepare("UPDATE projects SET agents=? WHERE id=?").run(
        JSON.stringify(agents),
        projectId
      );
      break;
    }
    case "submitRequirement":
    case "retryRequirement": {
      dispatch.id = enqueue(
        db,
        selected,
        tasks,
        payload,
        action === "retryRequirement"
      );
      if (dispatch.id && action === "submitRequirement" && payload.chat === true)
        noteRequirement(db, projectId, dispatch.id, payload.title.trim());
      break;
    }
    case "sendChat":
      dispatch.chat = sendChat(db, selected, payload);
      break;
    case "clearChat":
      clearChat(db, projectId);
      break;
    case "setCodeAccess":
      setCodeAccess(db, projectId, payload.on);
      break;
    case "addTask":
    case "updateTask": {
      const editing = action === "updateTask";
      const old = editing ? tasks.find((t) => t.id === payload.taskId) : undefined;
      if (editing && !old) throw new Error("任务不存在");
      if (
        editing &&
        payload.expectedAt !== undefined &&
        old.updatedAt !== payload.expectedAt
      )
        throw new Error("任务已更新，请刷新后重试");
      const agentId =
        editing && payload.agentId == null ? old.agentId : field(payload.agentId, 128);
      const agent = agents.find((a) => a.id === agentId);
      if (!agent && agentId !== old?.agentId) throw new Error("成员不存在");
      const status = editing ? payload.status : "todo";
      if (!statuses.has(status)) throw new Error("未知状态");
      if (old?.isRequirement || old?.parentId) {
        const root = old.isRequirement ? old : tasks.find((t) => t.id === old.parentId);
        if (
          root?.status === "running" ||
          old.status !== "review" ||
          status !== "done" ||
          agentId !== old.agentId ||
          payload.expectedAt !== old.updatedAt
        )
          throw new Error("自动任务仅支持验收待审核的交付");
      }
      const row = {
        id: old?.id ?? randomUUID(),
        title: old?.title ?? field(payload.title, 512),
        source: old?.source ?? "manual",
        agentId,
        status,
        at: new Date(
          Math.max(Date.now(), old ? Date.parse(old.updatedAt) + 1 : 0)
        ).toISOString(),
        description: old?.description ?? field(payload.description, 16000, false),
        message: editing ? field(payload.message, 16000, false) : "创建任务",
        kind: "manual",
      };
      if(old?.isRequirement){
        const f=readFlow(db,projectId,old.id);
        if(f?.level>=2){
          if(!f.codeVersion||!f.requiredGates?.length||f.bugs.some(b=>b.status!=="VERIFIED"))throw Error("缺少验证证据或仍有阻塞项");
          validateCompletion(f,f.requiredGates,f.codeVersion);
          if(f.level<4) verifyWorkspace(f);
        }
        accept(db,projectId,old.id);
      }
      saveRow(row, old);
      if (old?.isRequirement) syncFlow(db,projectId,old.id);
      if (old?.isRequirement) {
        for (const child of tasks.filter(
          (t) => t.parentId === old.id && t.status === "review"
        )) {
          const accepted = {
            ...row,
            id: child.id,
            title: child.title,
            agentId: child.agentId,
            description: child.description,
            at: new Date(
              Math.max(Date.parse(row.at), Date.parse(child.updatedAt) + 1)
            ).toISOString(),
          };
          saveRow(accepted, child);
        }
      }
      break;
    }
    default:
      throw new Error("未知操作");
  }
  if (action !== "snapshot") {
    refresh();
    tasks = tasksFor(db, projectId, false, tickets);
  }
  return {
    projects,
    project: { ...selected, agents, bridge, governance:snapshotGovernance(db,selected,!!link), automation: policyFor(db, projectId) },
    tasks,
    chat: chatFor(db, projectId),
    codeAccess: codeAccess(db, projectId),
  };
}

// 辅助配置 reads the project path only. It never writes the automation policy.
function setupTarget(payload) {
  const level = payload.level;
  if (!Number.isInteger(level) || level < 1 || level > 5) throw new Error("请选择 L1 到 L5");
  const db = connect();
  const project = db
    .prepare("SELECT id,name,path FROM projects WHERE id=?")
    .get(field(payload.projectId, 20));
  if (!project || identify(project.path) !== project.id)
    throw new Error("项目路径已改变，请检查项目设置");
  return { project, level };
}

export async function apply(action, payload = {}, { kick, chat } = {}) {
  if (action === "inspectFolder") return inspectFolder(payload.path);
  if (action === "listRepos") return listRepos();
  if (action === "cloneProject") {
    const path = await cloneRepo(payload);
    try {
      return await apply("addProject", {
        path,
        name: payload.name,
        template: payload.template,
        projectId: payload.projectId,
      });
    } catch (error) {
      // The folder was created by this clone a moment ago. Do not leave it half-registered.
      await rm(path, { recursive: true, force: true });
      throw error;
    }
  }
  if (action === "setupCheck") {
    const { project, level } = setupTarget(payload);
    return checkSetup(project, level);
  }
  if (action === "setupAdvise") {
    const { project, level } = setupTarget(payload);
    const goal =
      payload.goal === undefined || payload.goal === ""
        ? ""
        : field(payload.goal, 300);
    if (sensitive.test(goal)) throw new Error("请移除描述中的敏感信息");
    return advise(project, level, goal);
  }
  if (action === "setupRun") {
    const { project, level } = setupTarget(payload);
    if (typeof payload.step !== "string" || !/^[a-z]{2,20}$/.test(payload.step))
      throw new Error("找不到这一步");
    return runStep(project, level, payload.step);
  }
  if (action === "accountStatus") return accountStatus();
  if (action === "listAccounts") return listAccounts();
  if (action === "addAccount")
    return addAccount({ provider: payload.provider, label: payload.label });
  if (action === "loginAccount")
    return loginAccount(payload.account, payload.provider);
  if (action === "pending" || action === "projectContext") {
    field(payload.projectId, 20);
    let reader;
    try {
      reader = new DatabaseSync(join(home, "desk.sqlite"), { readOnly: true });
    } catch {
      throw new Error(
        "无法只读打开本地数据库，请先在 AgentDesk 初始化项目并检查读取权限"
      );
    }
    try {
      reader.exec("PRAGMA busy_timeout=3000; BEGIN");
      return execute(reader, action === "projectContext" ? "snapshot" : action, payload);
    } finally {
      reader.close();
    }
  }
  const db = connect();
  db.exec(action === "snapshot" ? "BEGIN" : "BEGIN IMMEDIATE");
  const dispatch = {};
  let result;
  try {
    result = execute(db, action, payload, dispatch);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (dispatch.chat) {
    const projectId = result.project.id;
    try {
      (chat ?? kickChat)(projectId, dispatch.chat);
    } catch {
      finishChat(projectId, dispatch.chat, {
        error: "无法启动对话进程，请检查安装后重试",
      });
      return apply("snapshot", { projectId });
    }
  }
  if (dispatch.id) {
    const projectId = result.project.id;
    try {
      (kick ?? startWorker)(projectId, dispatch.id);
    } catch {
      kickFailed(projectId, dispatch.id);
      return apply("snapshot", { projectId });
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await serve();

// Clears task copies left behind by runs that were stopped before they could clean up.
export function sweepJobCopies() {
  const rows = connect().prepare("SELECT state,result FROM requirements").all();
  return sweepRuns(
    rows.map((r) => r.result).concat(connect().prepare("SELECT json FROM flows3").all().map(r=>JSON.parse(r.json).workspace).filter(Boolean)),
    rows.some((r) => r.state === "running")
  );
}

export async function serve() {
  for await (const line of createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })) {
    let id = null;
    try {
      const request = JSON.parse(line);
      id = request.id ?? null;
      // 辅助配置 and cloning may take minutes. Do not hold the queue.
      if (/^(setup[A-Z]|cloneProject$|listRepos$|inspectFolder$)/.test(request.action)) {
        const reply = id;
        apply(request.action, request.payload).then(
          (result) => console.log(JSON.stringify({ id: reply, result })),
          (error) => console.log(JSON.stringify({ id: reply, error: error.message }))
        );
        continue;
      }
      const result = await apply(request.action, request.payload);
      console.log(JSON.stringify({ id, result }));
    } catch (error) {
      console.log(
        JSON.stringify({
          id,
          error: error instanceof SyntaxError ? "无效请求" : error.message,
        })
      );
    }
  }
}
