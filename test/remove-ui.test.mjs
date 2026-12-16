// Board removal UI logic (ui/remove.mjs), as used by the task board button and the confirmation dialog in ui/app.jsx.
// No React rendering here: these tests check the decisions the button and the dialog rely on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmRemoval, removal, removeBusy, removeConfirm, removeReadOnly } from "../ui/remove.mjs";

test("the remove button is enabled for idle tasks and disabled while running or read-only", () => {
  for (const status of ["todo", "failed", "blocked", "review", "done"]) assert.equal(removal({ id: "t", status }).allowed, true, status);
  assert.deepEqual(removal({ id: "t", status: "running" }), { allowed: false, hint: removeBusy });
  assert.deepEqual(removal({ id: "t", status: "done", shared: true, isRequirement: true }), { allowed: false, hint: removeReadOnly });
  assert.deepEqual(removal({ id: "t", status: "failed", shared: true, parentId: "r" }), { allowed: false, hint: removeReadOnly });
  assert.equal(removal({ id: "t", status: "todo", shared: true }).allowed, true, "a local task with a shared ticket can be removed");
  assert.equal(removal({ id: "t", status: "failed", shared: true, isRequirement: true, localExecution: true }).allowed, true, "executed here");
  assert.equal(removal({ id: "t", status: "failed", shared: true, parentId: "r", localExecution: true }).allowed, true);
  assert.equal(removeConfirm, "确定移除该任务？此操作不可撤销");
});

test("confirming sends one removeTask request; blocked or busy confirmations send nothing", async () => {
  const sent = [], run = async (...a) => { sent.push(a); return { tasks: [] }; };
  assert.deepEqual(await confirmRemoval({ task: { id: "t1", status: "todo" }, projectId: "p", busy: false, run }), { tasks: [] });
  assert.deepEqual(sent, [["removeTask", { project: "p", id: "t1" }]]);
  assert.equal(await confirmRemoval({ task: { id: "t2", status: "running" }, projectId: "p", busy: false, run }), undefined);
  assert.equal(await confirmRemoval({ task: { id: "t3", status: "todo" }, projectId: "p", busy: true, run }), undefined);
  assert.equal(await confirmRemoval({ task: { id: "t5", status: "done", shared: true, isRequirement: true }, projectId: "p", busy: false, run }), undefined);
  assert.equal(sent.length, 1);
});

test("a second confirm while the first request is in flight is ignored", async () => {
  let release, calls = 0;
  const run = () => { calls++; return new Promise((r) => (release = r)); };
  const task = { id: "t4", status: "failed" }, first = confirmRemoval({ task, projectId: "p", busy: false, run });
  assert.equal(await confirmRemoval({ task, projectId: "p", busy: false, run }), undefined);
  release("done");
  assert.equal(await first, "done");
  assert.equal(calls, 1);
});
