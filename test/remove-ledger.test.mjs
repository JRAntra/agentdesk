// removeTask keeps the task's ledger3 usage rows: they are billed model usage with their own id, so cost history and budgets
// survive a removal. Only the task's own rows in requirements, permits, flows3 and changes go.
import { project } from "./setup.mjs";
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { apply, tasksFor } from "../src/store.mjs";
import { connect } from "../src/db.mjs";

const tables = ["requirements", "permits", "flows3", "changes", "ledger3"];
const dirA = project("ledger-a"), dirB = project("ledger-b");
let a, b, db, tick = 0;
const usage = (p, feature) => db.prepare("SELECT count(*) AS n FROM ledger3 WHERE project=? AND feature=?").get(p, feature).n;
const dump = () => JSON.stringify(tables.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const board = (p) => tasksFor(db, { id: p }).map((t) => t.id);
const remove = (p, id) => apply("removeTask", { project: p, id });

function seed(p, id, parent = null) {
  const title = "需求 failed", agent = parent ? "fullstack" : "tl", at = new Date(Date.now() + ++tick).toISOString();
  db.prepare("INSERT INTO requirements(project,id,parent,agentId,title,description,state) VALUES(?,?,?,?,?,?,?)")
    .run(p, id, parent, agent, title, "", "failed");
  if (!parent) {
    db.prepare("INSERT INTO permits(project,id,revision,accounts) VALUES(?,?,?,?)").run(p, id, null, "{}");
    db.prepare("INSERT INTO flows3 VALUES(?,?,?)").run(p, id, JSON.stringify({ id, title, phase: "NEEDS_HUMAN_REVIEW", calls: 0, tokens: 0, repairs: 0,
      bugs: [], requirements: [], decisions: [], backlog: [], history: [] }));
  }
  db.prepare("INSERT INTO changes VALUES(?,?,?)").run(p, id, JSON.stringify({ id, title, agentId: agent, source: "queue", kind: "requirement", at,
    status: "failed", message: "seed" }));
  return id;
}
function spend(p, feature, role) {
  db.prepare("INSERT INTO ledger3(id,project,feature,role,provider,account,model,bug,tokens,estimated,cost,rate,state,at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(randomUUID(), p, feature, role, "Anthropic", "default", "test-model", null, 100, 0, 0.001, 0, "settled", Date.now());
}

before(async () => {
  a = (await apply("addProject", { path: dirA, name: "Ledger A" })).project.id;
  b = (await apply("addProject", { path: dirB, name: "Ledger B" })).project.id;
  db = connect();
  db.prepare("DELETE FROM projectLinks WHERE project=?").run(a);
});

const ledger = () => JSON.stringify(db.prepare("SELECT * FROM ledger3 ORDER BY rowid").all());
const rows = (table, p, id) => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE project=? AND ${table === "changes" ? "task" : "id"}=?`).get(p, id).n;

test("removing a failed requirement keeps its ledger3 usage rows untouched", async () => {
  const id = seed(a, randomUUID()), other = seed(a, randomUUID()), child = seed(a, randomUUID(), id);
  seed(b, id);
  for (const role of ["tl", "fullstack", "review"]) spend(a, id, role);
  spend(a, other, "tl");
  spend(b, id, "tl");
  const kept = ledger();
  assert.equal(usage(a, id), 3);
  const after = await remove(a, id);
  assert.ok(!after.tasks.some((t) => t.id === id), "the returned board no longer lists it");
  assert.equal(ledger(), kept, "every usage row stays exactly as it was");
  assert.equal(usage(a, id), 3, "the removed task's billed usage is kept");
  assert.equal(usage(a, other), 1, "another task's usage stays");
  assert.equal(usage(b, id), 1, "the same id in another project stays");
  for (const x of [id, child]) for (const t of ["requirements", "permits", "flows3", "changes"]) assert.equal(rows(t, a, x), 0, t + " " + x);
  assert.equal(rows("requirements", b, id), 1, "the same id in another project keeps its task");
  assert.ok(!board(a).includes(id) && !board(a).includes(child) && board(a).includes(other));
});

test("removal never deletes ledger3 rows, even when a ledger3 delete would fail", async () => {
  const id = seed(a, randomUUID());
  spend(a, id, "tl");
  const kept = ledger();
  db.exec("CREATE TEMP TRIGGER ledger_fails BEFORE DELETE ON ledger3 BEGIN SELECT RAISE(ABORT, 'ledger delete failed'); END");
  try {
    await remove(a, id);
  } finally {
    db.exec("DROP TRIGGER temp.ledger_fails");
  }
  assert.equal(ledger(), kept);
  assert.equal(rows("requirements", a, id), 0);
  assert.ok(!board(a).includes(id));
});

test("a failing delete of attached records rolls back and leaves usage as it was", async () => {
  const id = seed(a, randomUUID());
  spend(a, id, "tl");
  const before = dump();
  db.exec("CREATE TEMP TRIGGER ledger_permits_fail BEFORE DELETE ON permits BEGIN SELECT RAISE(ABORT, 'permits delete failed'); END");
  try {
    await assert.rejects(remove(a, id), /permits delete failed/);
  } finally {
    db.exec("DROP TRIGGER temp.ledger_permits_fail");
  }
  assert.equal(dump(), before);
  assert.ok(board(a).includes(id), "the task is still listed");
  await remove(a, id);
  assert.equal(rows("requirements", a, id), 0);
  assert.equal(usage(a, id), 1, "usage survives the removal");
});
