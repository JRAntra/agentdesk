import { project, log } from "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { apply } from "../src/store.mjs";
import { claim, finish, permission } from "../src/queue.mjs";
import { runWorker } from "../src/worker.mjs";
import { executeJob, failureLog, testLog, testSummary } from "../src/executor.mjs";
import { addsContext, failureLocations, selectSources } from "../src/context.mjs";

test("the generated title is only a preview: a one-line request reaches TL intact", async t => {
  const { project: { id: projectId } } = await apply("addProject", { path: project("long-request"), name: "Flow" });
  const w = new JSDOM('<div id="root"></div>', { runScripts: "outside-only", url: "http://localhost/" }).window;
  t.after(() => w.close());
  w.HTMLElement.prototype.scrollTo = w.HTMLElement.prototype.scrollIntoView = () => {};
  let id;
  w.desk = async (method, payload) => {
    const result = await apply(method, payload, { kick() {} });
    if (method === "submitRequirement") id = payload.id;
    return result;
  };
  async function wait(read) {
    for (let n = 0; n < 200; n++) {
      if (read()) return read();
      await delay(10);
    }
    assert.fail("Timed out waiting for " + read);
  }
  w.eval(readFileSync(new URL("../dist/app.js", import.meta.url), "utf8"));
  (await wait(() => w.document.querySelector("header button.primary"))).click();
  const box = await wait(() => w.document.querySelector(".chat-compose.requesting textarea"));
  const body = "需求".repeat(29) + "例📁 导航折叠后保留所有入口，重开恢复上个项目";
  Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box, body);
  box.dispatchEvent(new w.Event("input", { bubbles: true }));
  (await wait(() => w.document.querySelector(".chat-compose button.primary:enabled"))).click();
  await wait(() => id);
  const task = (await apply("snapshot", { projectId })).tasks.find(t => t.id === id);
  assert.ok(task.title.endsWith("…") && task.title.isWellFormed());
  assert.equal(task.description, body);
  await runWorker(projectId, id);
  const first = JSON.parse(readFileSync(log, "utf8").split("\n")[0]);
  assert.equal(first.kind, "plan");
  assert.ok(first.prompt.includes(body));
});

const failure = [
  "not ok 23 - create project", "  location: '/work/repo/src/new.test.js:117:1'", "  error: control missing",
  "  actual: " + "DOM dump".repeat(300), "  stack: |-",
  "    click (file:///work/repo/src/new.test.js:27:10)", "    TestContext (file:///work/repo/src/new.test.js:133:9)", "  ...",
  "not ok 24 - settings", "  error: assert.ok(find('main input[name=paused]'))",
  "  stack: |-", "    TestContext (file:///work/repo/src/new.test.js:165:10)", "    at /work/repo/private/file.js:30:2", "  ...",
  ...Array.from({ length: 90 }, (_, i) => "ok " + (25 + i) + " - unrelated " + i)
].join("\n");

test("each failing case keeps assertion and caller, limited to authorized source paths", () => {
  const evidence = failureLog(testLog(failure));
  assert.match(evidence, /control missing/);
  assert.match(evidence, /main input/);
  assert.doesNotMatch(evidence, /unrelated/);
  assert.deepEqual([...failureLocations(evidence, [{ path: "src/new.test.js" }])],
    [["src/new.test.js", [[117, 117], [27, 27], [133, 133], [165, 165]]]]);
  assert.match(testSummary(failure), /unrelated 89/);
  assert.match(failureLog("# Error: Cannot find module 'jsdom'\nnot ok 1 - test/setup.js\n  error: 'test failed'\n  ..."), /Cannot find module 'jsdom'/);
});

test("combine previously disjoint excerpts once, while subsets and cycles stay deduplicated", () => {
  const packet = (...numbers) => new Map([["src/app.js", new Set(numbers)]]);
  const paths = ["src/app.js"], history = [packet(1, 2), packet(2, 3)];
  assert.ok(addsContext(history, packet(3, 1), paths));
  history.push(packet(3, 1));
  assert.ok(!addsContext(history, packet(1, 3), paths));
  assert.ok(!addsContext(history, packet(2), paths));
  assert.ok(!addsContext(history, packet(5), ["irrelevant.js"]));
});

test("a current request through EOF wins over broad earlier requests in a small packet", () => {
  const path = "test/nav.test.js", text = Array.from({ length: 151 }, (_, i) => "line " + (i + 1)).join("\n");
  const coverage = new Map();
  const shown = selectSources([{ path: "src/large.js", text: text.repeat(50) }, { path, text }], {
    limit: 1100, terms: [], coverage,
    lines: new Map([["src/large.js", [[1, 5000]]], [path, [[1, 151]]]]),
    urgent: new Map([[path, [[39, 260]]]]),
  });
  for (let i = 39; i <= 151; i++) assert.ok(coverage.get(path).has(i - 1), "missing latest line " + i);
  assert.match(shown.find(f => f.path === path).content, /--- L\d+-151 ---/);
});

test("an L3 repair keeps both failing call sites and the current edited code across a repeated lookup", async () => {
  const path = project("handoff"), id = randomUUID(), name = "Regression";
  const { project: { id: projectId } } = await apply("addProject", { path, name });
  const file = "src/new.test.js";
  await apply("saveAutomation", { projectId, confirmed: true, automation: { level: 3, paused: false,
    paths: ["src/app.js", file], files: ["src/app.js"], test: "test" } });
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "adjust keep and shown", implement: true }, { kick() {} });
  const job = claim(projectId, id), packets = [];
  let checks = 0;
  const result = await executeJob({ job, policy: permission(job), guard: start => permission(job, start),
    progress() {}, stage: () => randomUUID(), finishStage() {},
    async ask(_, role, title, task, data) {
      if (role === "tl") return JSON.stringify(task.includes('"approved"') ? { approved: true, summary: "通过" } : { brief: title });
      if (role !== "fullstack") return JSON.stringify({ pass: true, evidence: "checked" });
      packets.push(data);
      if (packets.length === 1) return JSON.stringify({ edits: [{ path: "src/app.js", old: "keep = 300", new: "keep = 301" }],
        files: [{ path: file, content: Array.from({ length: 180 }, (_, i) => "// site " + (i + 1) + " regression fixture checking navigation").join("\n") }] });
      if (packets.length <= 3) return JSON.stringify({ need: ["src/app.js:95"] });
      return JSON.stringify({ edits: [{ path: "src/app.js", old: "shown = 80", new: "shown = 81" }] });
    }
  }, { test() { return ++checks === 1 ? { ok: false, log: failure } : { ok: true, summary: "tests passed" }; } });
  finish(job, "review", result);
  assert.equal(checks, 2);
  assert.equal(packets.length, 4);
  for (const data of packets.slice(1)) {
    for (const part of ["// site 133", "// site 165", "keep = 301", "control missing", "main input"])
      assert.ok(data.includes(part), part);
    assert.ok(!data.includes("private/file.js ==="));
    assert.match(data, /src\/new\.test\.js（全文，文件末行 L180）/);
  }
  assert.match(packets[2], /const filler88 = 88/);
  assert.match(packets[3], /已扩展/);
  assert.match(packets[3], /const filler53 = 53/);
});

test("a resumed developer receives the last finding of a long single-paragraph QA verdict", async () => {
  const { project: { id: projectId } } = await apply("addProject", { path: project("resume-qa"), name: "QA" });
  const id = randomUUID(), verdict = "已逐项核验。".repeat(100) + "最后一项还需实际点击新增入口";
  await apply("saveAutomation", { projectId, confirmed: true, automation: { level: 3, paused: false,
    paths: ["src/app.js"], files: ["src/app.js"], test: "test" } });
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "adjust keep", implement: true }, { kick() {} });
  const repairs = [];
  for (const resume of [false, true]) {
    if (resume) {
      const row = (await apply("snapshot", { projectId })).tasks.find(t => t.id === id);
      await apply("retryRequirement", { projectId, taskId: id, expectedAt: row.updatedAt }, { kick() {} });
    }
    const job = claim(projectId, id);
    await assert.rejects(executeJob({ job, policy: permission(job), guard: start => permission(job, start),
      progress() {}, stage: () => randomUUID(), finishStage() {},
      async ask(_, role, title, task, data) {
        if (role === "tl") return JSON.stringify({ brief: title });
        if (role === "tester") return JSON.stringify({ pass: false, evidence: verdict });
        if (resume || data.includes("## 反馈")) { repairs.push(data); throw Error("checkpoint"); }
        return JSON.stringify({ edits: [{ path: "src/app.js", old: "keep = 300", new: "keep = 301" }] });
      }
    }, { test: () => true }), /checkpoint/);
    finish(job, "failed", "checkpoint");
  }
  assert.equal(repairs.length, 2);
  for (const packet of repairs) assert.ok(packet.includes(verdict));
});
