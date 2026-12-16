// In a project linked to .agentdesk/, removeTask also deletes the task's own ticket (and its subtasks' tickets) and its checkpoint,
// staged after the database rows and put back if anything fails. Read-only shared history executed elsewhere stays refused.
// No other file changes: the project folder, the workspace and the other .agentdesk/ files stay.
import { project } from "./setup.mjs";
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { apply, tasksFor } from "../src/store.mjs";
import { connect } from "../src/db.mjs";
import { initialize, publish, shareFlow, stageRemoval } from "../src/bridge.mjs";

const dir = project("ticket-a"), meta = join(dir, ".agentdesk");
let a, db, tick = 0;
const ticket = (id) => join(meta, "tickets", id + ".json"), checkpoint = (id) => join(meta, "checkpoints", id + ".json");
const later = () => new Date(Date.now() + ++tick * 1000).toISOString();
const board = () => tasksFor(db, { id: a }).map((t) => t.id);
const remove = (id) => apply("removeTask", { project: a, id });
const count = (table, id) => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE project=? AND ${table === "changes" ? "task" : "id"}=?`).get(a, id).n;
const dump = () => JSON.stringify(["requirements", "permits", "flows3", "changes"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const leftovers = () => ["tickets", "checkpoints"].flatMap((s) => readdirSync(join(meta, s)).filter((f) => f.startsWith(".tmp-") || f.startsWith(".lock-")));
const untouched = () => [dir, join(dir, "src/app.js"), join(dir, "package.json"), join(meta, "project.json"), join(meta, "team.json")];

// A requirement this machine executed: database rows as the queue stores them, plus the ticket that record() publishes.
function local(id, state, parent = null) {
  const title = "需求 " + state, agentId = parent ? "fullstack" : "tl", at = later(), status = state === "queued" ? "running" : state;
  db.prepare("INSERT INTO requirements(project,id,parent,agentId,title,description,state) VALUES(?,?,?,?,?,?,?)").run(a, id, parent, agentId, title, "", state);
  if (!parent) {
    db.prepare("INSERT INTO permits(project,id,revision,accounts) VALUES(?,?,?,?)").run(a, id, null, "{}");
    db.prepare("INSERT INTO flows3 VALUES(?,?,?)").run(a, id, JSON.stringify({ id, title, phase: "NEEDS_HUMAN_REVIEW", calls: 0, tokens: 0, repairs: 0,
      bugs: [], requirements: [], decisions: [], backlog: [], history: [] }));
  }
  db.prepare("INSERT INTO changes VALUES(?,?,?)").run(a, id, JSON.stringify({ id, title, agentId, source: "queue", kind: "requirement", at, status, message: "seed" }));
  publish(dir, { id, title, agentId, status, message: "seed", at, description: "" }, { kind: parent ? "subtask" : "requirement", parentId: parent ?? undefined });
  return id;
}
const share = (id) => shareFlow(dir, { id, title: "需求", phase: "NEEDS_HUMAN_REVIEW", repairs: 0, updatedAt: Date.now() + ++tick * 1000 });

before(async () => {
  a = (await apply("addProject", { path: dir, name: "Ticket A" })).project.id;
  db = connect();
});

test("removing a local task deletes its own ticket and leaves every other file", async () => {
  let s = await apply("addTask", { projectId: a, title: "误添加的共享任务", agentId: "fullstack", description: "" });
  const t = s.tasks.find((x) => x.title === "误添加的共享任务");
  s = await apply("addTask", { projectId: a, title: "保留的任务", agentId: "fullstack", description: "" });
  const keep = s.tasks.find((x) => x.title === "保留的任务");
  assert.ok(t.shared && t.status === "todo" && existsSync(ticket(t.id)) && existsSync(ticket(keep.id)));
  const after = await remove(t.id);
  assert.ok(!after.tasks.some((x) => x.id === t.id), "the returned board no longer lists it");
  assert.ok(!existsSync(ticket(t.id)) && !board().includes(t.id));
  assert.ok(existsSync(ticket(keep.id)) && board().includes(keep.id), "another task's ticket stays");
  assert.deepEqual(leftovers(), []);
  for (const f of untouched()) assert.ok(existsSync(f), f);
});

test("a done task's ticket goes with it", async () => {
  let s = await apply("addTask", { projectId: a, title: "已完成的任务", agentId: "fullstack", description: "" });
  const m = s.tasks.find((x) => x.title === "已完成的任务");
  s = await apply("updateTask", { projectId: a, taskId: m.id, expectedAt: m.updatedAt, agentId: "fullstack", status: "done", message: "完成" });
  assert.equal(s.tasks.find((x) => x.id === m.id).status, "done");
  await remove(m.id);
  assert.ok(!existsSync(ticket(m.id)) && !board().includes(m.id));
  assert.deepEqual(leftovers(), []);
});

test("a failed local requirement goes with its rows, its subtask tickets and its checkpoint", async () => {
  const id = local(randomUUID(), "failed"), child = local(randomUUID(), "failed", id), tables = ["requirements", "permits", "flows3", "changes"];
  share(id);
  for (const f of [ticket(id), ticket(child), checkpoint(id)]) assert.ok(existsSync(f), f);
  await remove(id);
  for (const f of [ticket(id), ticket(child), checkpoint(id)]) assert.ok(!existsSync(f), f);
  for (const x of [id, child]) for (const t of tables) assert.equal(count(t, x), 0, t + " " + x);
  const ids = board();
  assert.ok(!ids.includes(id) && !ids.includes(child));
  assert.deepEqual(leftovers(), []);
  for (const f of untouched()) assert.ok(existsSync(f), f);
});

test("a shared requirement executed elsewhere stays read-only and keeps its ticket", async () => {
  const id = randomUUID();
  publish(dir, { id, title: "别处执行的需求", agentId: "tl", status: "done", message: "已验收", at: later(), description: "" }, { kind: "requirement" });
  const before = dump();
  await assert.rejects(remove(id), /只读/);
  assert.equal(dump(), before);
  assert.ok(existsSync(ticket(id)) && board().includes(id));
});

test("a queued local requirement is refused and keeps its ticket", async () => {
  const id = local(randomUUID(), "queued"), before = dump();
  await assert.rejects(remove(id), /任务正在执行，请先停止后再移除/);
  assert.equal(dump(), before);
  assert.ok(existsSync(ticket(id)) && board().includes(id));
});

test("a failing database delete rolls back and leaves the ticket and checkpoint as they were", async () => {
  const id = local(randomUUID(), "failed");
  share(id);
  const paths = [ticket(id), checkpoint(id)], read = () => paths.map((f) => readFileSync(f, "utf8"));
  const files = () => ["tickets", "checkpoints"].map((s) => readdirSync(join(meta, s)).sort());
  const before = dump(), content = read(), listing = files();
  db.exec("CREATE TEMP TRIGGER ticket_removal_fails BEFORE DELETE ON permits BEGIN SELECT RAISE(ABORT, 'permits delete failed'); END");
  try {
    await assert.rejects(remove(id), /permits delete failed/);
  } finally {
    db.exec("DROP TRIGGER temp.ticket_removal_fails");
  }
  assert.equal(dump(), before);
  assert.deepEqual(read(), content);
  assert.deepEqual(files(), listing);
  assert.deepEqual(leftovers(), []);
  assert.ok(board().includes(id), "the task is still listed");
  await remove(id);
  for (const f of paths) assert.ok(!existsSync(f), f);
  for (const f of untouched()) assert.ok(existsSync(f), f);
});

test("staged files are put back on rollback, deleted on commit, and restored when staging fails midway", () => {
  const other = project("ticket-stage"), m = join(other, ".agentdesk"), path = (x) => join(m, "tickets", x + ".json");
  initialize(other, "Stage", []);
  const ok = randomUUID(), bad = randomUUID();
  publish(other, { id: ok, title: "任务", agentId: "fullstack", status: "todo", message: "创建", at: later(), description: "" });
  const raw = readFileSync(path(ok), "utf8");
  let staged = stageRemoval(other, [ok]);
  assert.ok(!existsSync(path(ok)));
  staged.rollback();
  assert.equal(readFileSync(path(ok), "utf8"), raw);
  writeFileSync(path(bad), "{");
  assert.throws(() => stageRemoval(other, [ok, bad]), /无法读取/);
  assert.equal(readFileSync(path(ok), "utf8"), raw, "the file staged first is back");
  staged = stageRemoval(other, [ok]);
  staged.commit();
  assert.ok(!existsSync(path(ok)) && existsSync(path(bad)));
  assert.deepEqual(readdirSync(join(m, "tickets")).filter((f) => f.startsWith(".tmp-") || f.startsWith(".lock-")), []);
  assert.ok(existsSync(join(m, "project.json")) && existsSync(join(other, "src/app.js")));
});
