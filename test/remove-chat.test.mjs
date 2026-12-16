// removeTask also deletes the chat cards that point at the removed requirement (chats.kind='requirement', ref = id), only in that project.
import { project } from "./setup.mjs";
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { apply, tasksFor } from "../src/store.mjs";
import { connect } from "../src/db.mjs";

const dirA = project("chat-a"), dirB = project("chat-b");
let a, b, db, tick = 0;
const cards = (p, ref) => db.prepare("SELECT count(*) AS n FROM chats WHERE project=? AND kind='requirement' AND ref=?").get(p, ref).n;

function seed(p, id) {
  const title = "需求 failed", at = new Date(Date.now() + ++tick).toISOString();
  db.prepare("INSERT INTO requirements(project,id,parent,agentId,title,description,state) VALUES(?,?,?,?,?,?,?)").run(p, id, null, "tl", title, "", "failed");
  db.prepare("INSERT INTO permits(project,id,revision,accounts) VALUES(?,?,?,?)").run(p, id, null, "{}");
  db.prepare("INSERT INTO flows3 VALUES(?,?,?)").run(p, id, JSON.stringify({ id, title, phase: "NEEDS_HUMAN_REVIEW", calls: 0, tokens: 0, repairs: 0,
    bugs: [], requirements: [], decisions: [], backlog: [], history: [] }));
  db.prepare("INSERT INTO changes VALUES(?,?,?)").run(p, id, JSON.stringify({ id, title, agentId: "tl", source: "queue", kind: "requirement", at,
    status: "failed", message: "seed" }));
  return id;
}
function card(p, ref) {
  db.prepare("INSERT INTO chats(project,id,role,kind,text,ref,state,at) VALUES(?,?,?,?,?,?,?,?)")
    .run(p, randomUUID(), "user", "requirement", "需求 failed", ref, "done", new Date().toISOString());
}

before(async () => {
  a = (await apply("addProject", { path: dirA, name: "Chat A" })).project.id;
  b = (await apply("addProject", { path: dirB, name: "Chat B" })).project.id;
  db = connect();
  db.prepare("DELETE FROM projectLinks WHERE project=?").run(a);
});

test("removing a requirement deletes its chat cards in that project only", async () => {
  const id = seed(a, randomUUID());
  seed(b, id);
  card(a, id);
  card(b, id);
  assert.equal(cards(a, id), 1);
  const after = await apply("removeTask", { project: a, id });
  assert.ok(!after.tasks.some((t) => t.id === id), "the returned board no longer lists it");
  assert.equal(cards(a, id), 0, "no card points at the removed requirement");
  assert.equal(cards(b, id), 1, "the same id in another project keeps its card");
  assert.ok(!tasksFor(db, { id: a }).some((t) => t.id === id));
  assert.ok(tasksFor(db, { id: b }).some((t) => t.id === id));
});
