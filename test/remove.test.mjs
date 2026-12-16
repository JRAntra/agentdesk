// removeTask: hard delete of board tasks, scoped to (project,id), checked and applied in one IMMEDIATE transaction.
import { project } from "./setup.mjs";
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { apply, tasksFor } from "../src/store.mjs";
import { connect } from "../src/db.mjs";
import { createDeskServer } from "../src/server.mjs";

const busy = /任务正在执行，请先停止后再移除/, tables = ["requirements", "permits", "flows3", "changes"];
const dirA = project("remove-a"), dirB = project("remove-b");
let a, b, db, tick = 0;
const count = (table, p, id) => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE project=? AND ${table === "changes" ? "task" : "id"}=?`).get(p, id).n;
const dump = () => JSON.stringify(tables.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const board = (p) => tasksFor(db, { id: p }).map((t) => t.id);
const remove = (p, id) => apply("removeTask", { project: p, id });
// A requirement as the queue stores it: requirement row, permit, governance flow and board event.
function seed(p, id, state, { parent = null, token = null } = {}) {
  const title = "需求 " + state, agent = parent ? "fullstack" : "tl", at = new Date(Date.now() + ++tick).toISOString();
  db.prepare("INSERT INTO requirements(project,id,parent,agentId,title,description,state,token,deadline) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(p, id, parent, agent, title, "", state, token, token ? Date.now() + 120000 : null);
  if (!parent) {
    db.prepare("INSERT INTO permits(project,id,revision,accounts) VALUES(?,?,?,?)").run(p, id, null, "{}");
    db.prepare("INSERT INTO flows3 VALUES(?,?,?)").run(p, id, JSON.stringify({ id, title, phase: "NEEDS_HUMAN_REVIEW", calls: 0, tokens: 0, repairs: 0,
      bugs: [], requirements: [], decisions: [], backlog: [], history: [] }));
  }
  db.prepare("INSERT INTO changes VALUES(?,?,?)").run(p, id, JSON.stringify({ id, title, agentId: agent, source: "queue", kind: "requirement", at,
    status: state === "queued" ? "running" : state, message: "seed" }));
  return id;
}

before(async () => {
  a = (await apply("addProject", { path: dirA, name: "Remove A" })).project.id;
  b = (await apply("addProject", { path: dirB, name: "Remove B" })).project.id;
  db = connect();
  // Project A stands for a local-only project with no .agentdesk/ link, as in AgentDesk 3.0 data. Its board comes from the database alone.
  db.prepare("DELETE FROM projectLinks WHERE project=?").run(a);
});

test("removing a pending task drops it from tasksFor and the database", async () => {
  const s = await apply("addTask", { projectId: a, title: "误添加的任务", agentId: "fullstack", description: "" });
  const t = s.tasks.find((x) => x.title === "误添加的任务"), waiting = seed(a, randomUUID(), "blocked"), keep = seed(a, randomUUID(), "review");
  assert.equal(t.status, "todo");
  const after = await remove(a, t.id);
  assert.ok(!after.tasks.some((x) => x.id === t.id), "the returned board no longer lists it");
  await remove(a, waiting);
  const ids = board(a);
  assert.ok(!ids.includes(t.id) && !ids.includes(waiting) && ids.includes(keep));
  for (const id of [t.id, waiting]) assert.equal(count("requirements", a, id) + count("changes", a, id), 0);
  assert.equal(count("requirements", a, keep), 1);
});

test("removing a failed requirement also deletes permits, flows, events and subtasks", async () => {
  const id = seed(a, randomUUID(), "failed"), child = seed(a, randomUUID(), "failed", { parent: id });
  assert.equal(count("permits", a, id), 1);
  await remove(a, id);
  for (const x of [id, child]) for (const t of tables) assert.equal(count(t, a, x), 0, t + " " + x);
  const ids = board(a);
  assert.ok(!ids.includes(id) && !ids.includes(child));
});

test("running, queued or claimed tasks are refused and nothing changes", async () => {
  const queued = seed(a, randomUUID(), "queued"), running = seed(a, randomUUID(), "running", { token: randomUUID() });
  const sub = seed(a, randomUUID(), "failed", { parent: running });
  let s = await apply("addTask", { projectId: a, title: "外部执行中", agentId: "fullstack", description: "" });
  const m = s.tasks.find((x) => x.title === "外部执行中");
  s = await apply("updateTask", { projectId: a, taskId: m.id, expectedAt: m.updatedAt, agentId: "fullstack", status: "running", message: "已接单" });
  assert.equal(s.tasks.find((x) => x.id === m.id).status, "running");
  const before = dump();
  for (const id of [queued, running, sub, m.id]) await assert.rejects(remove(a, id), busy, id);
  assert.equal(dump(), before);
  const ids = board(a);
  for (const id of [queued, running, sub, m.id]) assert.ok(ids.includes(id));
});

test("unknown, foreign or malformed ids and a missing project fail without touching other tasks", async () => {
  const same = randomUUID();
  seed(a, same, "failed");
  seed(b, same, "failed");
  const other = seed(b, randomUUID(), "failed"), before = dump();
  await assert.rejects(remove(a, randomUUID()), /任务不存在/);
  await assert.rejects(remove(a, other), /任务不存在/);
  for (const bad of ["../x", "a b", "", 42, null]) await assert.rejects(remove(a, bad), /任务 ID 格式无效/);
  await assert.rejects(apply("removeTask", { id: same }), /请检查必填项/);
  await assert.rejects(apply("removeTask", { project: "0".repeat(20), id: same }), /项目不存在/);
  assert.equal(dump(), before);
  await remove(a, same);
  assert.equal(count("requirements", a, same), 0);
  assert.equal(count("requirements", b, same), 1, "the same id in another project stays");
  assert.equal(count("permits", b, same), 1);
  assert.ok(board(b).includes(same) && board(b).includes(other));
});

test("a failing delete of attached records rolls the whole removal back", async () => {
  const id = seed(a, randomUUID(), "failed"), before = dump();
  db.exec("CREATE TEMP TRIGGER removal_fails BEFORE DELETE ON permits BEGIN SELECT RAISE(ABORT, 'permits delete failed'); END");
  try {
    await assert.rejects(remove(a, id), /permits delete failed/);
  } finally {
    db.exec("DROP TRIGGER temp.removal_fails");
  }
  assert.equal(dump(), before);
  assert.ok(board(a).includes(id), "the task is still listed");
  await remove(a, id);
  assert.equal(count("requirements", a, id), 0);
});

test("a local task's shared ticket is deleted with it and nothing else on disk changes", async () => {
  const s = await apply("addTask", { projectId: b, title: "共享任务", agentId: "fullstack", description: "" });
  const t = s.tasks.find((x) => x.title === "共享任务"), ticket = join(dirB, ".agentdesk", "tickets", t.id + ".json");
  assert.ok(t.shared && existsSync(ticket));
  const after = await remove(b, t.id);
  assert.ok(!after.tasks.some((x) => x.id === t.id));
  assert.ok(!existsSync(ticket) && !board(b).includes(t.id));
  assert.ok(existsSync(join(dirB, ".agentdesk", "project.json")) && existsSync(join(dirB, "src/app.js")));
});

test("/api rejects removeTask without a valid Bearer token, like every other action", async () => {
  const token = "r".repeat(40), server = createDeskServer(token, async (action) => ({ action }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const base = "http://localhost:" + server.address().port;
    const call = (auth) => fetch(base + "/api", { method: "POST", headers: { "Content-Type": "application/json", Origin: base, ...(auth && { Authorization: auth }) },
      body: JSON.stringify({ action: "removeTask", payload: { project: a, id: randomUUID() } }) });
    assert.equal((await call()).status, 401);
    assert.equal((await call("Bearer " + "x".repeat(40))).status, 401);
    const ok = await call("Bearer " + token);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { result: { action: "removeTask" } });
  } finally {
    server.close();
  }
});

test("removal never touches the project folders or workspace files", () => {
  for (const f of [dirA, dirB, join(dirA, "src/app.js"), join(dirA, "package.json"), join(dirA, ".agentdesk/project.json"), join(dirB, ".agentdesk/project.json")])
    assert.ok(existsSync(f), f);
});
