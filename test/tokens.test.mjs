import { project } from "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { apply } from "../src/store.mjs";
import { claim, permission, finish } from "../src/queue.mjs";
import { executeJob } from "../src/executor.mjs";
import { pack, prompt } from "../src/llm.mjs";
import { estimateTokens } from "../src/util.mjs";
import { callReserve, focusedRepair, getFlow, reserveBudget, settleUsage } from "../src/flow.mjs";

// Replay a cross-file change on the same sources. One material request, one failed check,
// then independent verdicts. Count the actual prompts and scripted replies, never reservations.
const files = ["src/server.mjs", "src/catalog.mjs", "ui/app.jsx", "ui/app.css", "src/store.mjs", "src/queue.mjs", "src/chat.mjs"];
const edit = (path, old) => ({ path, old, new: old.replaceAll("2000", "2100") });
const server = edit("src/chat.mjs", "clean(payload.text, 2000)");
const form = edit("ui/app.jsx", "maxLength={requesting ? 4000 : 2000}");
const limit = edit("ui/app.jsx", 'body.length > 2000) return setProblem("单条消息最多 2000 字，请拆分发送")');

async function replay(dir, projectId, economy) {
  await apply("saveGovernance", { projectId, config: { economy } });
  const id = randomUUID(), title = "将 TL 对话的单条消息上限从 2000 改为 2100";
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title, size: "feature", implement: true }, { kick() {} });
  const job = claim(projectId, id);
  const replies = [
    ["tl", { brief: title, acceptance: ["前端和服务端限制一致，提需求仍为 4000"], architecture: false,
      files: ["src/chat.mjs", "ui/app.jsx"], focus: ["sendChat", "Chat", "maxLength", "2000", "单条消息"] }],
    ["fullstack", { need: ["ui/app.jsx", "src/chat.mjs"] }],
    ["fullstack", { edits: [server, form] }],
    ["fullstack", { edits: [limit] }],
    ["tester", { pass: true, evidence: "两端上限和提示已核对" }],
    ["review", { pass: true, evidence: "需求上限保留" }],
    ["tl", { approved: true, summary: "调整完成" }],
  ];
  const inputs = [], outputs = [];
  async function ask(_, role, _title, task, context, { brief }) {
    const [expected, reply] = replies.shift(), input = prompt(role, brief, pack(context), task);
    assert.equal(role, expected);
    for (const change of reply.edits ?? []) assert.ok(input.includes(change.old), "missing current text in " + role + " prompt: " + change.old);
    if (role === "review" || role === "tester" || (role === "tl" && reply.approved)) {
      for (const change of [server, form, limit]) assert.ok(input.includes(change.new), role + " must see the complete diff");
      assert.match(input, /npm run test passed/);
    }
    inputs.push(estimateTokens(input));
    outputs.push(estimateTokens(JSON.stringify(reply)));
    return JSON.stringify(reply);
  }
  const result = await executeJob({ job, policy: permission(job), guard: (start) => permission(job, start), ask,
    progress() {}, stage: () => randomUUID(), finishStage() {} }, {
    test(cwd) {
      assert.notEqual(cwd, dir);
      const missing = [server, form, limit].filter((c) => !readFileSync(join(cwd, c.path), "utf8").includes(c.new));
      return missing.length ? { ok: false, log: "FAIL ui/app.jsx: body.length and 单条消息 must use 2100" } : { ok: true, summary: "✓ chat limit" };
    },
  });
  finish(job, "review", result);
  assert.equal(replies.length, 0);
  const f = (await apply("snapshot", { projectId })).project.governance.flows.find((f) => f.id === id);
  assert.equal(f.phase, "AWAITING_ACCEPTANCE");
  assert.equal(f.repairs, 1);
  assert.deepEqual(f.gates.map((g) => g.name), ["implementation", "npm:test", "tester", "review", "tl"]);
  const sum = (a) => a.reduce((n, v) => n + v, 0);
  return { inputs, total: sum(inputs) + sum(outputs), hash: f.diffHash };
}

test("L3 token replay keeps the same diff, repair and verification gates", async (t) => {
  const dir = project("replay");
  mkdirSync(join(dir, "ui"));
  for (const file of files) copyFileSync(file, join(dir, file));
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "fixture"], { cwd: dir });
  const { project: { id: projectId } } = await apply("addProject", { name: "Replay", path: dir });
  await apply("saveAutomation", { projectId, confirmed: true, automation: { level: 3, paused: false, paths: ["src", "ui"], files, test: "test" } });
  const full = await replay(dir, projectId, 0), lean = await replay(dir, projectId, 1);
  // The same replay with the executor at 1c990b5 measured 116,111. Economy off also
  // benefits from the shared lookup fixes, so it is not the pre-change baseline.
  const baseline = 116111;
  t.diagnostic(JSON.stringify({ baseline, full, lean }));
  assert.equal(lean.hash, full.hash);
  assert.ok(lean.total * 10 <= baseline, "estimated input + output exceeded 10% of the pre-change replay");
});

async function verificationFixture(name, options = {}) {
  const path = project(name), id = randomUUID(), title = "keep 和 shown 上限";
  const { project: { id: projectId } } = await apply("addProject", { path, name });
  await apply("saveAutomation", { projectId, confirmed: true,
    automation: { level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test" } });
  await apply("saveGovernance", { projectId, config: { maxReviews: options.maxReviews ?? 2 } });
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title, implement: true }, { kick() {} });
  const calls = [], checks = [], stages = [];
  const snapshot = () => apply("snapshot", { projectId });
  const state = async () => (await snapshot()).project.governance.flows.find(f => f.id === id);
  async function run({ message, interrupt, testKey = "runner-1" } = {}) {
    if (calls.length) {
      const task = (await snapshot()).tasks.find(t => t.id === id);
      await apply("retryRequirement", { projectId, taskId: id, expectedAt: task.updatedAt, message }, { kick() {} });
    }
    const job = claim(projectId, id);
    const ask = async (_, role, _title, task, data) => {
      const phase = role === "tl" && !task.includes('"approved"') ? "design" : role;
      const first = !calls.some(c => c.phase === phase);
      calls.push({ phase, data });
      if (phase === interrupt) throw Error("interrupted");
      const header = "// " + "prior text ".repeat(options.large ? 800 : 110) + "\n// padding".repeat(6);
      if (phase === "design") return JSON.stringify({ brief: title });
      if (options.lookup && phase === "fullstack" && calls.filter(c => c.phase === phase).length === 2)
        return JSON.stringify({ need: ["src/app.js:1-124,132"] });
      if (phase === "fullstack") return JSON.stringify({ edits: [{ path: "src/app.js",
        old: first ? "const keep = 300;" : "const shown = 80;", new: first ? header + "\nconst keep = 301;" : "const shown = 81;" }] });
      if (phase === "tl") return JSON.stringify({ approved: true, summary: "验收通过" });
      if (phase === "review" && first && options.reject)
        return JSON.stringify({ pass: false, complete: options.complete, evidence: "shown 应为 81" });
      return JSON.stringify({ pass: true, evidence: phase + " checked" });
    };
    try {
      const result = await executeJob({ job, policy: permission(job), guard: start => permission(job, start), ask, progress() {},
        stage: role => (stages.push(role), randomUUID()), finishStage() {} },
      { testKey, test(cwd) { checks.push(readFileSync(join(cwd, "src/app.js"), "utf8")); return { ok: true, summary: options.summary ?? "suite " + checks.length }; } });
      finish(job, "review", result);
    } catch (e) {
      finish(job, "failed", "中断");
      if (!interrupt || e.message !== "interrupted") throw e;
    }
    return state();
  }
  return { run, calls, checks, stages };
}

test("a live repair lookup uses focused excerpts before any checkpoint restart", async () => {
  const { run, calls, checks } = await verificationFixture("live-lookup", { reject: true, lookup: true });
  const final = await run();
  const prompts = calls.filter(c => c.phase === "fullstack").map(c => c.data);
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /const keep = 301;/);
  assert.match(prompts[2], /const shown = 80;/);
  assert.match(prompts[2], /const filler118 = 118;/);
  assert.ok((prompts[2].match(/export const filler/g) ?? []).length < 60);
  assert.equal(checks.length, 2);
  assert.equal(final.phase, "AWAITING_ACCEPTANCE");
});

test("large patches keep one full inspection and pass the same tree, tests and verdicts to TL", async () => {
  const summary = "tests 3 · pass 3 · fail 0 · skipped 0 · todo 0\n· checked both limits\n✓ keep\n✓ shown\n✓ regression";
  const { run, calls } = await verificationFixture("large-evidence", { large: true, summary });
  const final = await run();
  assert.deepEqual(calls.map(c => c.phase), ["design", "fullstack", "tester", "review", "tl"]);
  const [qa, inspect, tl] = calls.slice(-3).map(c => c.data);
  for (const data of [qa, inspect, tl]) assert.ok(data.includes(summary));
  for (const data of [qa, tl]) {
    assert.ok(data.includes(final.codeVersion));
    assert.doesNotMatch(data, /prior text/);
  }
  assert.match(inspect, /prior text.*\n\+\/\/ padding/s);
  assert.match(inspect, /\+const keep = 301/);
  assert.match(tl, /tester checked/);
  assert.match(tl, /review checked/);
  assert.equal(final.phase, "AWAITING_ACCEPTANCE");
});

test("sparse test evidence still requires the full change for QA and TL", async () => {
  const { run, calls } = await verificationFixture("large-sparse", { large: true });
  await run();
  for (const { data } of calls.slice(-3)) assert.match(data, /prior text/);
});

test("the last 5% absorbs accounting variance, never a new call or an overrun", async () => {
  for (const actual of [51000, 51967, 51968]) {
    const path = project("buffer" + actual), id = randomUUID();
    const { project: { id: projectId } } = await apply("addProject", { path, name: "Buffer" + actual });
    await apply("saveGovernance", { projectId, config: { featureTokens: 51967, projectTokens: 51967 } });
    await apply("submitRequirement", { projectId, id, title: "核对预算" }, { kick() {} });
    const job = claim(projectId, id), flow = getFlow(job);
    const reserve = () => reserveBudget(path, job, id, "tl", { provider: "codex", model: "example" }, "summary");
    settleUsage(reserve(), actual);
    if (actual <= 51967) {
      assert.equal(flow.check().tokens, actual);
      assert.throws(reserve, e => e.publicReason.includes("预算不足"));
    } else assert.throws(() => flow.check(), e => e.publicReason.includes("预算不足"));
    finish(job, "failed", "预算测试");
  }
});

test("only a focused correction on an existing tree uses a smaller output reserve", () => {
  const state = { config: { economy: 1 }, codeVersion: "tree", activeBug: "b", bugs: [{ id: "b", status: "OPEN", testId: "npm:test" }] };
  assert.ok(focusedRepair(state));
  for (const override of [{ codeVersion: null }, { config: { economy: 0 } }, { activeBug: null },
    { bugs: [{ id: "b", status: "OPEN", testId: "implementation" }] }]) assert.equal(focusedRepair({ ...state, ...override }), false);
  assert.ok(callReserve("fullstack", "codex", true) < callReserve("fullstack", "codex"));
  assert.equal(callReserve("review", "codex", true), callReserve("review", "codex"));
});

test("only TL with complete verdicts on this tree can dispatch inside the closing buffer", async () => {
  for (const stale of [false, true]) {
    const path = project("closing-" + stale), id = randomUUID();
    const { project: { id: projectId } } = await apply("addProject", { path, name: "Closing" + stale });
    await apply("saveGovernance", { projectId, config: { featureTokens: 51967, projectTokens: 51967 } });
    await apply("submitRequirement", { projectId, id, title: "终验收尾" }, { kick() {} });
    const job = claim(projectId, id), flow = getFlow(job), codeVersion = "a".repeat(40);
    const reserve = () => reserveBudget(path, job, id, "tl", { provider: "codex", model: "example" }, "summary");
    settleUsage(reserve(), 47000);
    const requiredGates = ["implementation", "npm:test", "tester", "review", "tl"];
    flow.step("LOCKED", { requiredGates, requirements: [{ locked: true, version: 1, brief: "验收", requiredGates }] });
    flow.step("TESTING", { codeVersion });
    flow.step("REVIEW");
    flow.step("VALIDATING", { gates: requiredGates.slice(0, -1).map(name => ({
      name, pass: true, evidence: "validated", codeVersion: stale && name === "review" ? "b".repeat(40) : codeVersion,
    })) });
    if (stale) assert.throws(reserve, e => e.publicReason.includes("预算不足"));
    else {
      settleUsage(reserve(), 4500);
      assert.equal(flow.check().tokens, 51500);
    }
    finish(job, "failed", "预算测试");
  }
});

test("resuming at TL reuses only the exact tested and reviewed tree, even at the review limit", async () => {
  const { run, calls, checks, stages } = await verificationFixture("checkpoint", { maxReviews: 1 });
  const first = await run({ interrupt: "tl" }), final = await run();
  assert.equal(final.phase, "AWAITING_ACCEPTANCE");
  assert.equal(first.codeVersion, final.codeVersion);
  assert.deepEqual(first.gates, final.gates.slice(0, -1));
  assert.deepEqual(calls.map(c => c.phase), ["design", "fullstack", "tester", "review", "tl", "tl"]);
  assert.deepEqual(stages, ["fullstack", "tester", "review"]);
  assert.equal(checks.length, 1);
  assert.equal(final.reviews, 1);
});

test("an edited workspace cannot resume using old test evidence", async () => {
  const { run, calls, checks } = await verificationFixture("modified-copy");
  const first = await run({ interrupt: "review" });
  appendFileSync(join(first.workspace, "src/app.js"), "\n// unexpected edit\n");
  const n = calls.length;
  await assert.rejects(run(), error => /隔离副本已变更/.test(error.publicReason));
  assert.equal(calls.length, n);
  assert.equal(checks.length, 1);
});

test("interrupted review resumes without repeating successful tests or using a missing verdict", async () => {
  const { run, calls, checks } = await verificationFixture("resume-review", { maxReviews: 1 });
  const first = await run({ interrupt: "review" }), final = await run();
  assert.deepEqual(calls.map(c => c.phase), ["design", "fullstack", "tester", "review", "review", "tl"]);
  assert.equal(checks.length, 1);
  assert.equal(final.phase, "AWAITING_ACCEPTANCE");
  assert.deepEqual(first.gates, final.gates.slice(0, 3));
  assert.equal(final.reviews, 1);
});

for (const complete of [true, false]) test("repairs rerun tests; incremental inspection requires prior coverage " + complete, async () => {
  const { run, calls, checks } = await verificationFixture("delta" + complete, { reject: true, complete });
  const final = await run();
  assert.equal(final.phase, "AWAITING_ACCEPTANCE");
  assert.equal(final.repairs, 1);
  assert.equal(checks.length, 2);
  assert.notEqual(checks[0], checks[1]);
  assert.ok(final.gates.every(g => g.codeVersion === final.codeVersion && g.pass));
  assert.equal(final.bugs[0].verifiedAt, final.codeVersion);
  for (const role of ["tester", "review"]) {
    const [first, second] = calls.filter(c => c.phase === role);
    assert.match(first.data, /prior text/);
    assert.match(second.data, /suite 2/);
    assert.match(second.data, /\+const shown = 81/);
    if (role === "tester" || complete) {
      assert.match(second.data, /修复差异/);
      assert.match(second.data, /shown 应为 81/);
      assert.doesNotMatch(second.data, /prior text/);
      assert.ok(second.data.length < first.data.length);
    } else assert.match(second.data, /prior text/);
  }
  assert.match(calls.at(-1).data, /prior text/);
});

for (const modify of [{ message: "增加新条件" }, { testKey: "runner-2" }]) test("changed scope invalidates verdicts " + JSON.stringify(modify), async () => {
  const { run, calls, checks } = await verificationFixture(modify.message ? "new-note" : "new-image");
  const first = await run({ interrupt: "review" }), final = await run(modify);
  assert.notEqual(first.verificationScope, final.verificationScope);
  assert.equal(final.phase, "AWAITING_ACCEPTANCE");
  assert.equal(checks.length, 2);
  assert.equal(calls.filter(c => c.phase === "fullstack").length, modify.message ? 2 : 1);
  assert.equal(calls.filter(c => c.phase === "tester").length, 2);
  assert.match(calls.filter(c => c.phase === "tester").at(-1).data, /prior text/);
});
