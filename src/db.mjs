// One local SQLite database in WAL mode. Tables and columns stay compatible with AgentDesk 3.0 data.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { home, ID, STATUSES, sensitive, eventTitle, optionalEffort, projectId, iso } from "./util.mjs";
import { publish } from "./bridge.mjs";

const schema = `
TABLE projects(id TEXT PRIMARY KEY,name TEXT,path TEXT UNIQUE,agents TEXT);
TABLE projectLinks(project TEXT PRIMARY KEY,bridgeId TEXT);
TABLE changes(project TEXT,task TEXT,data TEXT);
INDEX by_project ON changes(project);
TABLE requirements(project TEXT,id TEXT,parent TEXT,agentId TEXT,title TEXT,description TEXT,
  providers TEXT,messages TEXT DEFAULT '[]',state TEXT,token TEXT,deadline INTEGER,result TEXT DEFAULT '',updated TEXT,PRIMARY KEY(project,id));
INDEX requirements_parent ON requirements(project,parent);
INDEX requirements_state ON requirements(state,deadline);
TABLE automation(project TEXT PRIMARY KEY,policy TEXT);
TABLE workflowSettings(project TEXT PRIMARY KEY,json TEXT NOT NULL);
TABLE permits(project TEXT,id TEXT,revision TEXT,accounts TEXT,started INTEGER DEFAULT 0,PRIMARY KEY(project,id));
TABLE chats(project TEXT,id TEXT,role TEXT,kind TEXT,text TEXT DEFAULT '',ref TEXT,proposal TEXT,state TEXT,at TEXT,PRIMARY KEY(project,id));
INDEX chats_by_project ON chats(project,at);
TABLE chatPrefs(project TEXT PRIMARY KEY,code INTEGER);
TABLE limits3(project TEXT PRIMARY KEY,json TEXT NOT NULL);
TABLE flows3(project TEXT,id TEXT,json TEXT NOT NULL,PRIMARY KEY(project,id));
TABLE ledger3(id TEXT PRIMARY KEY,project TEXT,feature TEXT,role TEXT,provider TEXT,account TEXT,model TEXT,
  bug TEXT,tokens INTEGER,estimated INTEGER,cost REAL,rate REAL,state TEXT,at INTEGER);
INDEX ledgerByFeature ON ledger3(project,feature,role);`.replace(/^(TABLE|INDEX) /gm, "CREATE $1 IF NOT EXISTS ");

const file = () => join(home(), "desk.sqlite");
let database, depth = 0;
export function connect() {
  if (database) return database;
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file());
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;" + schema);
    // v1: the default task budget rose from 100,000 to 600,000 Token; saved settings still on the old default follow it.
    // v2: the per-agent, per-request, call and time limits rose with it.
    const version = db.prepare("PRAGMA user_version").get().user_version;
    const raise = (key, from, to) => `UPDATE limits3 SET json=json_set(json,'$.${key}',${to}) WHERE json_extract(json,'$.${key}')=${from};`;
    if (version < 1) db.exec(raise("featureTokens", 100000, 600000));
    if (version < 2) db.exec(raise("agentTokens", 80000, 400000) + raise("requestTokens", 60000, 120000) +
      raise("maxCalls", 25, 60) + raise("maxMinutes", 30, 90));
    // v3: a bug fix round re-sends the developer request, so 20,000 Token per bug stopped every repair.
    if (version < 3) db.exec(raise("bugTokens", 20000, 150000));
    // v4: a developer call carries about 100,000 tokens of code, so 400,000 per member allowed only four.
    if (version < 4) db.exec(raise("agentTokens", 400000, 500000));
    // v5: fixing one bug takes a material request, a developer round and the checks, about 200,000 tokens.
    if (version < 5) db.exec(raise("bugTokens", 150000, 300000) + "PRAGMA user_version=5");
    // Only migrate the former default. In-flight ledgers and custom budgets stay intact.
    if (version < 6) db.exec(raise("featureTokens", 600000, 1000000) + "PRAGMA user_version=6");
    db.exec("COMMIT");
  } catch (e) {
    db.close();
    throw e;
  }
  return (database = db);
}
export function tx(fn, mode = "IMMEDIATE") {
  const db = connect();
  if (depth) return fn(db);
  db.exec(mode === "READ" ? "BEGIN" : "BEGIN IMMEDIATE");
  depth++;
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  } finally {
    depth--;
  }
}
export function readOnly(fn) {
  let db;
  try { db = new DatabaseSync(file(), { readOnly: true }); } catch { throw Object.assign(Error("项目未接入"), { code: "ENOENT" }); }
  try {
    db.exec("PRAGMA busy_timeout=3000; BEGIN");
    return fn(db);
  } finally {
    db.close();
  }
}

export function reportEvent(input, { projectPath, source = "report" }) {
  const { id = randomUUID(), agentId, status, provider, model, kind, tokens, durationMs } = input;
  const ok = (v, optional) => (optional && v === undefined) || (typeof v === "string" && ID.test(v) && !sensitive.test(v));
  if (!ok(id) || !ok(agentId) || !ok(model, true) || !ok(kind, true) || !STATUSES.includes(status) ||
    (provider !== undefined && !["OpenAI", "Anthropic", "Google"].includes(provider)) ||
    ![tokens, durationMs].every((v) => v === undefined || (Number.isSafeInteger(v) && v >= 0)) || !["bridge", "report"].includes(source))
    throw Error("Invalid event metadata.");
  const message = eventTitle(input.message, 360);
  const event = { id, title: eventTitle(input.title), agentId, status, at: iso(), message, model, provider, tokens, durationMs, kind, source,
    effort: optionalEffort(input.effort), requestedEffort: optionalEffort(input.requestedEffort) };
  const path = realpathSync(projectPath), project = projectId(path);
  tx((db) => {
    if (db.prepare("SELECT 1 FROM requirements WHERE project=? AND id=?").get(project, id)) throw Error("自动任务只能通过调度器更新");
    publish(path, event, { kind: "report" });
    db.prepare("INSERT INTO changes VALUES(?,?,?)").run(project, id, JSON.stringify(event));
  });
  return id;
}
