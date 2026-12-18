import { project } from "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { apply } from "../src/store.mjs";
import { claim, finish, permission } from "../src/queue.mjs";
import { executeJob, buildTrace, testSummary } from "../src/executor.mjs";
import { getFlow, roleLimit, reserveBudget, settleUsage, fieldFailure, focusedCase, callReserve, verificationLimit, extendCheckpoint } from "../src/flow.mjs";
import { lookupTargets, locateLookup, pendingLookup, lookupReceipt, selectSources } from "../src/context.mjs";
import { reviewInfo } from "../src/review.mjs";

const need = ["src/store.js:291-356", "src/bridge.js:publish", "src/bridge.js:stageRemoval",
  "src/bridge.js:readBridge", "src/api.js:任务创建、更新", "src/ui.js:包含 task-line 的组件"];
const rows = (n, label) => Array.from({ length: n }, (_, i) => "// " + label + " " + (i + 1) + " " + "-".repeat(75)).join("\n");
const fixtures = {
  "src/stale.js": rows(1880, "stale"), "src/store.js": rows(390, "store"), "src/ui.js": rows(710, "ui") + "\nconst selector = 'task-line';",
  "src/api.js": "// API dispatch table\n" + rows(120, "api"),
  "src/bridge.js": rows(500, "bridge") + "\nexport function publish() {}\nexport function stageRemoval() {}\nexport function readBridge() {}",
  "src/handlers.js": "export function actualHandler() {}",
  "src/blocked.js": "const api_key = 'test-only-fixture-value';\nfunction hiddenHandler() {}",
  "src/outside.js": "export function outsideHandler() {}"
};
const base = Object.keys(fixtures).slice(0, 4);
test("container build evidence needs a matching pretest, build and test sequence", () => {
  const scripts = { pretest: "npm run build", build: "node build.mjs", test: "node --test" };
  const step = name => "> example@1 " + name + "\n> " + scripts[name] + "\n";
  const log = step("pretest") + step("build") + step("test");
  assert.equal(buildTrace(log, "test", scripts), "同一容器 npm 执行记录 · pretest → build → test");
  for (const output of [step("test"), step("test") + step("build"), log.replace("build.mjs", "other.mjs"),
    log.replace("example@1 build", "other@1 build"), log.replace("npm run build", "echo build")])
    assert.equal(buildTrace(output, "test", scripts), "");
});
test("the detailed container summary retains both the evidence source and the artifact hash", () => {
  const line = "JSDOM loaded dist/app.js " + "a".repeat(150) + " SHA-256 " + "b".repeat(64);
  assert.equal(testSummary("# evidence: " + line, 8000), "· " + line);
  assert.doesNotMatch(testSummary("# evidence: " + line + " password=something", 8000), /something/);
});
test("repeated diagnostics cannot push a distinct middle observation out of the review", () => {
  const repeated = ("# evidence: repeated " + "x".repeat(100) + "\n").repeat(44);
  const report = testSummary(repeated + "# evidence: middle case\n" + repeated, 8000);
  assert.match(report, /middle case/);
  assert.match(report, /记录 88 次/);
  assert.ok(report.length < 8000);
});
test("receipts exclude the terminal newline in full and trimmed packets", () => {
  const path = "src/eol.js", files = [{ path, text: rows(100, "line") + "\n" }];
  const lookup = lookupTargets([path + ":100", path + ":101"], files);
  Object.assign(lookup, locateLookup(lookup, files));
  for (const limit of [100000, 600]) {
    const coverage = new Map();
    selectSources(files, { coverage, limit, terms: [], lines: lookup.lines });
    const { delivered, gaps } = lookupReceipt(lookup, coverage, files);
    assert.equal(delivered[0].ranges.at(-1)[1], 100);
    assert.deepEqual(gaps, ["src/eol.js:101（末行 100）"]);
  }
});
test("only explicitly authorized same-tree independent verdicts share the closing allowance", () => {
  const names = ["implementation", "npm:test", "npm:build", "tester", "review", "tl"];
  const req = { locked: true, base: "base", revision: "rev", requiredGates: names };
  const gates = names.map(name => ({ name, pass: true, codeVersion: "tree", evidence: "proof" }));
  const f = { phase: "TESTING", requirements: [req], codeVersion: "tree", diffHash: "proof", gates: gates.slice(0, 3),
    closingGrant: { base: "base", revision: "rev", keep: 10000 } };
  const limit = (role, overrides) => verificationLimit({ ...f, ...overrides }, role, 1000000);
  assert.equal(limit("tester"), 990000);
  assert.equal(limit("review", { phase: "REVIEW", gates: gates.slice(0, 4) }), 990000);
  for (const role of ["fullstack", "arbitrator", "review", "tl"]) assert.equal(limit(role), 950000);
  for (const override of [{ codeVersion: "stale" }, { closingGrant: undefined }, { diffHash: "changed" },
    { phase: "DEVELOPING" }, { gates: gates.slice(0, 2) }, { gates: f.gates.map(g => ({ ...g, pass: false })) }])
    assert.equal(limit("tester", override), 950000);
});
test("a small edit reserve requires matching field-level assertion diffs on this version", () => {
  const failure = (name, key) => "not ok " + name + "\n  + actual - expected\n  -   " + key + ": undefined,\n  name: 'AssertionError'\n";
  const bug = { id: "bug", codeVersion: "a", testId: "npm:test", status: "OPEN", evidence: failure(1, "code") + failure(2, "code") };
  const f = { codeVersion: "a", config: { economy: 1 }, activeBug: bug.id, bugs: [bug] };
  assert.equal(fieldFailure(f), "code");
  assert.equal(fieldFailure({ ...f, bugs: [{ ...bug, evidence: bug.evidence + "另有 1 项失败" }] }), undefined);
  assert.equal(fieldFailure({ ...f, codeVersion: "b" }), undefined);
  assert.ok(callReserve("fullstack", "codex", "field", true) < callReserve("fullstack", "codex", true, true));
  bug.evidence += failure(3, "another");
  assert.equal(fieldFailure(f), undefined);
  bug.evidence = failure(1, "code") + "not ok 2 - TypeError";
  assert.equal(fieldFailure(f), undefined);
});
test("only a single current, added test case qualifies for the smaller repair packet", () => {
  const path = "test/added.test.mjs";
  const evidence = "not ok 23 - seed\n  location: '/work/repo/" + path + ":10:1'\n  error: 'version mismatch'";
  const bug = { id: "bug", codeVersion: "a", testId: "npm:test", status: "OPEN", evidence };
  const f = { codeVersion: "a", config: { economy: 1 }, activeBug: bug.id, bugs: [bug], changedFiles: [path] };
  assert.equal(focusedCase(f), true);
  assert.equal(callReserve("fullstack", "codex", "case", true), 6000);
  assert.equal(callReserve("fullstack", "codex", true, true), 12000);
  for (const override of [{ codeVersion: "old" }, { changedFiles: [] }, { config: { economy: 0 } }, { activeBug: "another" }])
    assert.equal(focusedCase({ ...f, ...override }), false);
  for (const override of [{ testId: "npm:build" }, { status: "CLOSED" }, { evidence: "not ok 23 - seed" },
    { evidence: evidence + "\nnot ok 24 - another" }, { evidence: evidence + "\n另有 1 项失败" }])
    assert.equal(focusedCase({ ...f, bugs: [{ ...bug, ...override }] }), false);
});
test("retry shares only the locked task's verification reserve and preserves the ledger through TL", async () => {
  const path = project("verified-closing"), id = randomUUID();
  const { project: { id: projectId } } = await apply("addProject", { path, name: "Verified closing" });
  await apply("saveAutomation", { projectId, confirmed: true,
    automation: { level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test" } });
  const idle = { kick() {} };
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "keep", implement: true }, idle);
  const calls = [];
  async function run(retry) {
    if (retry) {
      const task = (await apply("snapshot", { projectId })).tasks.find(t => t.id === id);
      await apply("retryRequirement", { projectId, taskId: id, expectedAt: task.updatedAt, shareClosing: true }, idle);
    }
    const job = claim(projectId, id), flow = getFlow(job);
    const reserve = role => reserveBudget(path, job, id, role, { provider: "codex", model: "test" }, "check");
    if (!retry) for (const role of ["fullstack", "architect", "arbitrator"]) {
      for (let n = 0; n < 4; n++) settleUsage(reserve(role), 75000);
    }
    try {
      const result = await executeJob({ job, policy: permission(job), guard: start => permission(job, start),
        stage: () => randomUUID(), finishStage() {}, progress() {},
        async ask(_, role, title, task) {
          calls.push(role);
          if (role === "tl" && !task.includes('"approved"')) return JSON.stringify({ brief: title });
          if (role === "fullstack") {
            settleUsage(reserve(role), 48000);
            return JSON.stringify({ edits: [{ path: "src/app.js", old: "keep = 300", new: "keep = 301" }] });
          }
          settleUsage(reserve(role), role === "tl" ? 7000 : 20000);
          return JSON.stringify(role === "tl" ? { approved: true, summary: "ok" } : { pass: true, evidence: "checked" });
        }
      }, { flow, test: () => true, testKey: "closing" });
      finish(job, "review", result);
    } catch (e) {
      if (retry || !e.publicReason) throw e;
      finish(job, "failed", e.publicReason);
    }
    return (await apply("snapshot", { projectId })).project.governance.flows[0];
  }
  const blocked = await run(false);
  assert.equal(blocked.tokens, 948000);
  assert.equal(blocked.phase, "BUDGET_EXHAUSTED");
  const done = await run(true);
  assert.equal(done.codeVersion, blocked.codeVersion);
  assert.equal(done.tokens, 995000);
  assert.equal(done.phase, "AWAITING_ACCEPTANCE");
  assert.deepEqual(calls, ["tl", "fullstack", "tester", "tester", "review", "tl"]);
});
test("a blocked arbitration resumes before repair, once, with the same evidence and an isolated budget", async () => {
  const path = project("arbitration-allowance"), id = randomUUID();
  const { project: { id: projectId } } = await apply("addProject", { path, name: "Admission" });
  await apply("saveAutomation", { projectId, confirmed: true,
    automation: { level: 3, paused: false, paths: ["src", "test/added.test.js", "test/unused.test.js"], files: ["src/app.js"], test: "test" } });
  const idle = { kick() {} }, snapshot = () => apply("snapshot", { projectId });
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "keep", implement: true }, idle);
  const after = [];
  async function run(retry) {
    const job = claim(projectId, id), flow = getFlow(job);
    const reserve = role => reserveBudget(path, job, id, role, { provider: "codex", model: "test" }, "check");
    if (!retry) {
      flow.update({ progressWatch: true });
      for (const role of ["fullstack", "architect", "tl"]) for (let n = 0; n < 4; n++) settleUsage(reserve(role), 75000);
    } else {
      assert.equal(flow.config.featureTokens, 1500000);
      assert.equal(flow.config.maxCalls, 75);
      assert.equal(roleLimit(flow.data(), "fullstack"), 1200000);
      assert.equal(roleLimit(flow.data(), "tester"), 500000);
      assert.equal(flow.data().tokens, 948000);
    }
    try {
      const result = await executeJob({ job, policy: permission(job), guard: start => permission(job, start),
        stage: () => randomUUID(), finishStage() {}, progress() {},
        async ask(_, role, title, task, data) {
          if (retry) after.push(role);
          if (role === "tl") return JSON.stringify(retry ? { approved: true, summary: "ok" } : { brief: title });
          if (role === "arbitrator") {
            settleUsage(reserve(role), 8000);
            assert.ok(retry);
            assert.equal(data.sameFailureOnSameTree, false);
            assert.equal(data.history.length, 1);
            assert.match(data.history[0].evidence, /补测边界/);
            assert.equal(data.testProvenance.base, flow.data().base);
            assert.deepEqual(data.testProvenance.added, ["test/added.test.js"]);
            return JSON.stringify({ decision: "FIX_REQUIRED", progress: true, reason: "新证据", nextStep: "验证边界" });
          }
          if (role === "fullstack") {
            if (retry) assert.match(data, /验证边界/);
            settleUsage(reserve(role), retry ? 30000 : 48000);
            const files = retry ? [] : [{ path: "test/added.test.js", content: "// new test" }];
            return JSON.stringify({ files, edits: [{ path: "src/app.js", old: retry ? "keep = 301" : "keep = 300",
              new: retry ? "keep = 302" : "keep = 301" }] });
          }
          return JSON.stringify({ pass: retry, evidence: retry ? "checked" : "补测边界" });
        }
      }, { flow, test: () => true, testKey: "paused" });
      finish(job, "review", result);
    } catch (e) {
      if (retry || !e.publicReason) throw e;
      finish(job, "failed", e.publicReason);
    }
    return (await snapshot()).project.governance.flows[0];
  }
  const first = await run(false);
  assert.equal(first.phase, "BUDGET_EXHAUSTED");
  const extend = overrides => extendCheckpoint({ id: projectId, path }, id, { tokens: first.tokens, calls: first.calls,
    version: first.codeVersion, featureTokens: 1500000, fullstackTokens: 1200000, maxCalls: 75, ...overrides });
  assert.throws(() => extend({ version: "stale" }));
  assert.throws(() => extend({ tokens: 0 }));
  extend();
  assert.throws(() => extend());
  const state = await snapshot();
  assert.equal(state.project.governance.config.featureTokens, 1000000);
  assert.equal(state.project.governance.config.maxCalls, 60);
  await apply("retryRequirement", { projectId, taskId: id, expectedAt: state.tasks.find(t => t.id === id).updatedAt,
    review: "repair", message: "请完成独立仲裁和补验" }, idle);
  const result = await run(true);
  assert.equal(result.phase, "AWAITING_ACCEPTANCE");
  assert.equal(result.repairs, 1);
  assert.equal(result.bugs[0].arbitrationCount, 1);
  assert.equal(result.bugs[0].observations.length, 1);
  assert.deepEqual(after, ["arbitrator", "fullstack", "tester", "review", "tl"]);
});

test("a preflight call shortfall preserves the paid arbitration and resumes its exact repair", async () => {
  const path = project("preflight-stop"), id = randomUUID(), idle = { kick() {} };
  const { project: { id: projectId } } = await apply("addProject", { path, name: "Preflight" });
  await apply("saveAutomation", { projectId, confirmed: true,
    automation: { level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test" } });
  await apply("saveGovernance", { projectId, config: { maxCalls: 4 } });
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "keep", implement: true }, idle);
  const snapshot = () => apply("snapshot", { projectId }), roles = [];
  async function run(resumed) {
    const job = claim(projectId, id), flow = getFlow(job);
    if (!resumed) flow.update({ progressWatch: true });
    try {
      const result = await executeJob({ job, policy: permission(job), guard: start => permission(job, start),
        stage: () => randomUUID(), finishStage() {}, progress() {},
        async ask(_, role, title, task, text) {
          roles.push(role);
          if (role === "tl" && !resumed) return JSON.stringify({ brief: title });
          settleUsage(reserveBudget(path, job, id, role, { provider: "codex", model: "test" }, "test"), 500);
          if (role === "arbitrator") return JSON.stringify({ decision: "FIX_REQUIRED", progress: true, reason: "new evidence", nextStep: "verify second boundary" });
          if (role === "fullstack") {
            if (resumed) assert.match(text, /verify second boundary/);
            return JSON.stringify({ edits: [{ path: "src/app.js", old: resumed ? "keep = 301" : "keep = 300", new: resumed ? "keep = 302" : "keep = 301" }] });
          }
          return JSON.stringify(role === "tl" ? { approved: true, summary: "ok" } : { pass: resumed, evidence: "check" });
        }
      }, { flow, test: () => true, testKey: "preflight" });
      finish(job, "review", result);
    } catch (e) {
      if (resumed || !e.publicReason) throw e;
      finish(job, "failed", e.publicReason);
    }
    return (await snapshot()).project.governance.flows[0];
  }
  const first = await run(false);
  assert.equal(first.phase, "BUDGET_EXHAUSTED");
  assert.match(first.reason, /剩余模型调用次数不足/);
  assert.equal(first.calls, 3);
  assert.equal(first.repairs, 1);
  extendCheckpoint({ id: projectId, path }, id, { version: first.codeVersion, calls: 3, tokens: 1500,
    featureTokens: 1100000, fullstackTokens: 500000, maxCalls: 7 });
  await apply("retryRequirement", { projectId, taskId: id, expectedAt: (await snapshot()).tasks.find(t => t.id === id).updatedAt }, idle);
  const last = await run(true);
  assert.equal(last.phase, "AWAITING_ACCEPTANCE");
  assert.equal(last.tokens, 3500);
  assert.equal(last.repairs, 1);
  assert.deepEqual(roles, ["tl", "fullstack", "tester", "arbitrator", "fullstack", "tester", "review", "tl"]);
});
test("an old paused checkpoint restores the unsatisfied batch on its own version only", () => {
  const f = { requested: { files: base }, checkpoint: { reason: "补充材料与上一轮相同，未再次扣费。重复请求：" + need.join("、") } };
  assert.deepEqual(pendingLookup(f), need);
  assert.deepEqual(pendingLookup({ ...f, codeVersion: "different" }), []);
  assert.deepEqual(pendingLookup({ ...f, requested: { pending: [need[0]] } }), [need[0]]);
});

test("a new allowance revision must match the previous authorization and a new paid checkpoint", async () => {
  const path = project("allowance-revision"), id = randomUUID(), idle = { kick() {} };
  const { project: { id: projectId } } = await apply("addProject", { path, name: "New allowance" });
  await apply("saveAutomation", { projectId, confirmed: true,
    automation: { level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test" } });
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "revision", implement: true }, idle);
  const scope = { id: projectId, path }, version = "a".repeat(40);
  const snapshot = () => apply("snapshot", { projectId });
  const current = async () => (await snapshot()).project.governance.flows[0];
  async function spend(retry) {
    if (retry) {
      const task = (await snapshot()).tasks.find(t => t.id === id);
      await apply("retryRequirement", { projectId, taskId: id, expectedAt: task.updatedAt }, idle);
    }
    const job = claim(projectId, id), flow = getFlow(job);
    if (!retry) flow.step("LOCKED", { codeVersion: version, requirements: [{ version: 1, locked: true, level: 3,
      base: "base", revision: job.revision, brief: "revision" }] });
    const debit = role => reserveBudget(path, job, id, role, { provider: "codex", model: "test" }, "x");
    const roles = retry ? ["review"] : ["architect", "tester"];
    for (const role of roles) for (let n = 0; n < 5; n++) settleUsage(debit(role), 95000);
    assert.throws(() => debit("fullstack"), /预算不足/);
    finish(job, "failed", "预算暂停");
    const f = await current();
    return { tokens: f.tokens, calls: f.calls, version };
  }
  const first = await spend(false);
  extendCheckpoint(scope, id, { ...first, featureTokens: 1500000, fullstackTokens: 1200000, maxCalls: 75 });
  const prior = (await current()).budgetGrant;
  const change = (state, replaces) => extendCheckpoint(scope, id, { ...state, replaces,
    featureTokens: 2000000, fullstackTokens: 1500000, maxCalls: 90 });
  assert.throws(() => change(first, prior.at));
  const second = await spend(true);
  assert.throws(() => change(second, "stale"));
  assert.throws(() => change(second));
  change(second, prior.at);
  const f = await current();
  assert.deepEqual(f.budgetHistory, [prior]);
  assert.equal(f.tokens, 1425000);
  assert.equal(f.calls, 15);
  assert.equal(f.budgetGrant.featureTokens, 2000000);
  assert.equal((await snapshot()).project.governance.config.featureTokens, 1000000);
});
test("even at 64k, current symbols and UI rows precede 60 old spans; a cache hit without lines is a gap", () => {
  const files = Object.entries(fixtures).slice(0, 5).map(([path, text]) => ({ path, text }));
  const extra = lookupTargets(need, files), coverage = new Map();
  Object.assign(extra, locateLookup(extra, files));
  const lines = new Map([["src/stale.js", Array.from({ length: 60 }, (_, n) => [1 + n * 20, 1200 + n * 10])]]);
  const result = selectSources(files, { limit: 64000, terms: extra.terms, lines, targets: extra.targets, urgent: extra.lines, coverage });
  assert.ok(result.reduce((n, f) => n + f.content.length, 0) <= 64000);
  assert.deepEqual(lookupReceipt(extra, coverage, files).gaps, []);
  coverage.delete("src/ui.js");
  coverage.get("src/store.js").delete(291);
  const { delivered, gaps } = lookupReceipt(extra, coverage, files);
  assert.ok(!delivered.some(d => d.path === "src/ui.js"));
  assert.match(gaps.join(), /src\/ui.js.*未进入/);
  assert.match(gaps.join(), /291-356.*不完整/);
});

async function fixture(name, respond, testRun = () => true, inspection, { observe, final } = {}) {
  const dir = project(name), id = randomUUID();
  for (const [path, text] of Object.entries(fixtures)) writeFileSync(dir + "/" + path, text);
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("add", "src");
  git("-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "lookup fixture");
  const { project: { id: projectId } } = await apply("addProject", { path: dir, name });
  const paths = ["src/app.js", ...Object.keys(fixtures).slice(0, -1)];
  if (inspection) paths.push("test/added.test.js");
  await apply("saveAutomation", { projectId, confirmed: true, automation: { level: 3, paused: false, paths, files: base, test: "test" } });
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: name, implement: true }, { kick() {} });
  const job = claim(projectId, id), flow = getFlow(job), calls = [], messages = [];
  let error;
  try {
    const result = await executeJob({ job, policy: permission(job), guard: start => permission(job, start),
      stage: () => randomUUID(), finishStage() {}, progress: m => messages.push(m),
      async ask(_, role, title, task, data) {
        calls.push(role);
        if (role === "tl" && task.includes('"approved"')) final?.(data);
        if (role === "tl") return JSON.stringify(task.includes('"approved"') ? { approved: true, summary: "通过" } : { brief: title, files: base });
        if (["review", "tester"].includes(role)) return JSON.stringify(inspection?.(role, data) ?? { pass: true, evidence: "checked" });
        const spend = (tokens, text = data) => settleUsage(reserveBudget(dir, job, id, role, { provider: "codex", model: "fixture" }, text), tokens);
        return JSON.stringify(respond(role, data, calls.filter(r => r === "fullstack").length, spend));
      }
    }, { flow, test: testRun, observe });
    finish(job, "review", result);
  } catch (e) {
    if (!e.publicReason) throw e;
    error = e.publicReason;
    finish(job, "failed", error);
  }
  const f = (await apply("snapshot", { projectId })).project.governance.flows.find(f => f.id === id);
  return { f, calls, messages, error, projectId, id };
}
const edit = { edits: [{ path: "src/store.js", old: "// store 291 ", new: "// updated 291 " }] };
test("local observations follow the frozen tree and never override a failed gate", async () => {
  const seen = [], checked = [];
  const inspect = (role, input) => {
    const version = seen.at(-1);
    assert.ok(input.includes("probe " + version));
    if (seen.length === 2) assert.ok(!input.includes("probe " + seen[0]));
    checked.push(role);
    if (seen.length === 1) return { pass: false, evidence: "unresolved regression" };
  };
  const { f, error } = await fixture("observation", (_, __, n) => n === 1 ? edit :
    { edits: [{ path: "src/store.js", old: "// updated 291 ", new: "// revised 291 " }] },
    () => true, inspect, {
      observe({ cwd, version }) {
        assert.equal(execFileSync("git", ["write-tree"], { cwd, encoding: "utf8" }).trim(), version);
        seen.push(version);
        return "probe " + version;
      },
      final: input => inspect("tl", input)
    });
  assert.equal(f.phase, "AWAITING_ACCEPTANCE", error);
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  assert.deepEqual(checked, ["tester", "tester", "review", "tl"]);
  assert.deepEqual(f.observation, { codeVersion: f.codeVersion, evidence: "probe " + f.codeVersion });
  assert.ok(f.gates.every(g => !g.evidence.includes("probe ")));
});
test("an oversized patch reports its exact excess before tests and can be reduced without skipping verification", async () => {
  const path = "test/added.test.js", duplicate = rows(160, "repeated");
  let runs = 0;
  const { f, error } = await fixture("patch-size", (role, input, n) => {
    assert.equal(role, "fullstack");
    if (n === 1) return { ...edit, files: [{ path, content: duplicate + "\n" + rows(1550, "padding") }] };
    const [, size, limit] = input.match(/Git -U0）(\d+) \/ (\d+) 字符/);
    assert.ok(+size > +limit);
    assert.ok(input.includes("至少精简 " + (size - limit) + " 字符"));
    return { edits: [{ path, old: duplicate, new: "// shared" }] };
  }, () => (++runs, true), () => {});
  assert.equal(f.phase, "AWAITING_ACCEPTANCE", error);
  assert.equal(runs, 1);
  assert.ok(f.gates.every(g => g.pass && g.codeVersion === f.codeVersion));
});
test("a single failing new case fits the remaining member allowance without dropping final diagnostics or gates", async () => {
  const path = "test/added.test.js", inspected = [];
  const failure = "not ok 17 - seed\n  location: '/work/repo/" + path + ":384:1'\n  error: 'version mismatch'\n" +
    "    at check (/work/repo/src/store.js:291:7)";
  let runs = 0;
  const { f, error } = await fixture("focused-repair", (role, input, n, spend) => {
    assert.equal(role, "fullstack");
    if (n === 1) {
      for (let i = 0; i < 5; i++) spend(96800, "previous round");
      return { ...edit, files: [{ path, content: rows(383, "seed") + "\ncheck({ expectedVersion: null });" }] };
    }
    assert.match(input, /本版只有一个新增测试用例失败/);
    assert.match(input, /expectedVersion: null/);
    assert.match(input, /updated 291/);
    assert.doesNotMatch(input, /seed 240 /);
    spend(9000);
    return { edits: [{ path, old: "expectedVersion: null", new: "expectedVersion: version" }] };
  }, () => ++runs === 1 ? { ok: false, log: failure } : { ok: true,
    summary: "tests 3 · pass 3 · fail 0 · skipped 0 · todo 0\n" + ("· " + "a".repeat(120) + "\n").repeat(44) + "· late check\n✓ A\n✓ B\n✓ C" },
  (role, text) => {
    inspected.push(role);
    assert.match(text, /late check/);
    assert.match(text, /expectedVersion: version/);
  });
  assert.equal(f.phase, "AWAITING_ACCEPTANCE", error);
  assert.equal(f.tokens, 493000);
  assert.equal(runs, 2);
  assert.deepEqual(inspected, ["tester", "review"]);
  assert.deepEqual(f.gates.map(g => g.name), ["implementation", "npm:test", "tester", "review", "tl"]);
});
for (const complete of [true, false]) test("large regression suite reuses only a complete prior inspection · " + complete, async () => {
  const qa = [], review = [], file = "test/added.test.js";
  let count = 0;
  const { f } = await fixture("large-qa-" + complete, (_, __, n) => n === 1 ?
    { ...edit, files: [{ path: file, content: rows(500, "old suite") + "\n// boundary check" }] } :
    { edits: [{ path: file, old: "// boundary check", new: "// repaired boundary" }] },
    () => ({ ok: true, summary: "tests 3 · pass 3 · fail 0 · skipped 0 · todo 0\n· execution " + ++count + "\n✓ A\n✓ B\n✓ C" }),
    (role, text) => {
      (role === "tester" ? qa : review).push(text);
      if (role === "tester" && qa.length === 1) return { pass: false, complete, evidence: "missing boundary proof" };
    });
  assert.equal(f.phase, "AWAITING_ACCEPTANCE", f.reason);
  assert.equal(count, 2);
  assert.match(qa[0], /old suite 1 /);
  assert.match(qa[1], /missing boundary proof/);
  assert.ok(qa[1].includes("相对基线新增的测试文件：" + file));
  assert.match(qa[1], /execution 2/);
  assert.match(qa[1], /repaired boundary/);
  assert.equal(qa[1].includes("old suite 1 "), !complete);
  assert.equal(qa[1].includes("修复差异"), complete);
  assert.match(review[0], /old suite 1 /);
  assert.match(review[0], /updated 291/);
});
test("a 300k cache can replace stale modules, deliver all targets and reach the gates", async () => {
  assert.ok(Object.values(fixtures).join("").length > 300000);
  const { f, calls, error, messages } = await fixture("dynamic", (role, input, n) => {
    assert.equal(role, "fullstack");
    if (n === 1) return { need };
    for (const part of ["function publish", "function readBridge", "function stageRemoval", "task-line", "API dispatch", "store 291 ", "store 356 "])
      assert.ok(input.includes(part), part);
    return edit;
  });
  assert.equal(error, undefined);
  assert.deepEqual(calls, ["tl", "fullstack", "fullstack", "tester", "review", "tl"]);
  assert.equal(f.phase, "AWAITING_ACCEPTANCE");
  assert.equal(f.receipts.length, 1);
  assert.ok(f.receipts[0].delivered.every(d => d.ranges.length));
  assert.equal(f.receipts[0].delivered.length, 4);
  assert.deepEqual(f.receipts[0].gaps, []);
  assert.ok(messages.some(m => /已交付源码.*bridge.js/.test(m)));
});

test("repair packets join broad requests before dispatch, even when more than 64k is required", async () => {
  let checks = 0;
  const { f, error } = await fixture("repair-packet", (role, input, n) => {
    assert.equal(role, "fullstack");
    if (n === 1) return { need: ["src/store.js:291"] };
    if (n === 2) return edit;
    if (n === 3) return { need: ["src/store.js:1-390", "src/bridge.js:1-503", "src/ui.js:550-711"] };
    for (const tag of ["store 1 ", "updated 291 ", "store 390 ", "bridge 1 ", "bridge 500 ", "stageRemoval", "ui 550 ", "task-line"])
      assert.ok(input.includes(tag), tag);
    return { edits: [{ path: "src/store.js", old: "// updated 291 ", new: "// fixed 291 " }] };
  }, () => ++checks === 1 ? { ok: false, log: "FAIL: cross-file contract" } : true);
  assert.equal(error, undefined);
  assert.equal(f.repairs, 1);
  assert.equal(f.phase, "AWAITING_ACCEPTANCE");
  assert.deepEqual(f.receipts.at(-1).gaps, []);
});
test("wrong filename is relocated within the authorized tree; missing and sensitive requests are not credited", async () => {
  const { f, error } = await fixture("locate", (role, input, n) => {
    if (n === 1) return { need: ["src/api.js:actualHandler", "src/store.js:291", "src/blocked.js:hiddenHandler", "outsideHandler"] };
    assert.match(input, /function actualHandler/);
    assert.doesNotMatch(input, /function (hiddenHandler|outsideHandler)|test-only-fixture-value/);
    return edit;
  });
  assert.equal(error, undefined);
  assert.ok(f.receipts[0].redirects.includes("actualHandler → src/handlers.js:1"));
  assert.match(f.receipts[0].gaps.join(), /疑似包含/);
  assert.ok(!f.receipts[0].delivered.some(d => /blocked|outside/.test(d.path)));
});
test("a pre-patch loop gets independent arbitration and a concrete review path, without a fictitious repair", async () => {
  const { f, calls, error } = await fixture("arbitrate", (role, data) => {
    if (role === "arbitrator") {
      assert.equal(data.duplicate, true);
      return { decision: "STOP", reason: "缺少接口定义", nextStep: "请指出接口定义的授权路径" };
    }
    return { need: ["src/bridge.js:1-900", "src/handlers.js:1"] };
  });
  assert.match(error, /需人工复核/);
  assert.deepEqual(calls, ["tl", "fullstack", "fullstack", "arbitrator"]);
  assert.equal(f.repairs, 0);
  assert.equal(f.decisions.at(-1).decision, "NO_PROGRESS");
  assert.equal(reviewInfo(f).name, "开发材料交付");
  assert.equal(reviewInfo(f).canVerify, false);
  assert.match(reviewInfo(f).items[0], /接口定义/);
});
test("a redirected lookup gets one fresh packet and still needs every independent gate", async () => {
  const { calls, f, error } = await fixture("redirect", (role, input, n) => {
    if (role === "arbitrator") return { decision: "REDIRECT", need: ["src/store.js:291-300"], reason: "另有定义", nextStep: "核对新位置" };
    if (n < 3) return { need: ["src/bridge.js:1-900", "src/handlers.js:1"] };
    assert.match(input, /核对新位置/);
    return edit;
  });
  assert.equal(error, undefined);
  assert.deepEqual(calls.slice(-5), ["arbitrator", "fullstack", "tester", "review", "tl"]);
  assert.equal(f.phase, "AWAITING_ACCEPTANCE");
});

test("a policy conflict in a lookup stops immediately and a decision resumes with the cited paths", async () => {
  const request = "src/bridge.js:publish 请人工裁定旧版兼容测试与新增断言的冲突";
  const { f, calls, id, projectId } = await fixture("policy-question", (_, input, n) =>
    ({ need: n === 1 ? ["src/stale.js:1-1200"] : [request] }));
  assert.deepEqual(calls, ["tl", "fullstack", "fullstack"]);
  assert.equal(f.phase, "NEEDS_HUMAN_REVIEW");
  assert.equal(f.repairs, 0);
  assert.deepEqual(reviewInfo(f).items, [request]);
  const state = await apply("snapshot", { projectId });
  const message = "旧测试保持不变，核对 src/store.js:289-294 以及 src/handlers.js:1";
  await apply("retryRequirement", { projectId, taskId: id, expectedAt: state.tasks.find(t => t.id === id).updatedAt,
    review: "repair", message }, { kick() {} });
  const job = claim(projectId, id), flow = getFlow(job);
  const report = await executeJob({ job, policy: permission(job), guard: start => permission(job, start),
    stage: () => randomUUID(), finishStage() {}, progress() {},
    async ask(_, role, title, task, input) {
      if (role === "fullstack") {
        assert.ok(input.includes(message));
        assert.match(input, /actualHandler/);
        assert.match(input, /store 291 /);
        assert.doesNotMatch(input, /stale 1000 |请人工裁定/);
        return JSON.stringify(edit);
      }
      return JSON.stringify(role === "tl" ? { approved: true, summary: "ok" } : { pass: true, evidence: "ok" });
    }
  }, { flow, test: () => true });
  finish(job, "review", report);
  const final = (await apply("snapshot", { projectId })).project.governance.flows[0];
  assert.deepEqual(final.receipts.at(-1).need, ["src/store.js:289-294", "src/handlers.js:1"]);
  assert.equal(final.repairs, 0);
});

test("the decision center shows delivered ranges and requires explicit confirmation for a task-only grant", async t => {
  const { projectId, id } = await fixture("lookup-ui", role => role === "arbitrator" ?
    { decision: "STOP", reason: "接口缺失", nextStep: "核对授权定义" } :
    { need: ["src/bridge.js:1-900", "src/handlers.js:1"] });
  const { JSDOM } = await import("jsdom");
  const w = new JSDOM('<div id="root"></div>', { runScripts: "outside-only", url: "http://localhost/" }).window;
  t.after(() => w.close());
  w.HTMLElement.prototype.scrollTo = w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  let retries = 0;
  w.desk = (method, payload) => {
    if (method === "retryRequirement") retries++;
    return apply(method, { projectId, ...payload }, { kick() {} });
  };
  const find = sel => w.document.querySelector(sel);
  const button = title => [...w.document.querySelectorAll("button")].find(b => b.textContent.trim() === title);
  async function wait(fn) {
    for (let n = 0; n < 200; n++) {
      const found = await fn();
      if (found) return found;
      await delay(10);
    }
    assert.fail("missing " + fn);
  }
  w.eval(readFileSync(new URL("../dist/app.js", import.meta.url), "utf8"));
  for (const title of ["执行治理", "决策中心"]) (await wait(() => button(title))).click();
  (await wait(() => find(".gov-decision .gov-actions button.primary"))).click();
  const panel = await wait(() => find(".human-review"));
  assert.match(panel.textContent, /开发材料交付/);
  assert.match(find("dialog").textContent, /开发材料交付记录.*src\/bridge.js.*1–503/s);
  assert.equal(panel.querySelector("select").options.length, 1);
  panel.querySelector("[name=message]").value = "核对已授权文件";
  panel.querySelector("details:last-of-type input[name=lookupTokens]").value = "850000";
  panel.querySelector("[name=lookupFiles]").value = "src/outside.js";
  button("提交复核并继续").click();
  await wait(() => w.document.body.textContent.includes("请确认本单补充授权"));
  assert.equal(retries, 0);
  panel.querySelector("[name=confirmLookup]").click();
  button("提交复核并继续").click();
  const grant = await wait(async () => (await apply("snapshot", { projectId })).project.governance.flows.find(f => f.id === id).lookupGrant);
  assert.equal(retries, 1);
  assert.deepEqual(grant.readOnly, ["src/outside.js"]);
  assert.equal(grant.fullstackTokens, 850000);
});

test("lookup grants require confirmation, apply only to this task and cannot write a read-only file", async () => {
  const { f, projectId, id } = await fixture("contract", (role) => role === "arbitrator" ?
    { decision: "STOP", reason: "接口缺失", nextStep: "补充定义" } : { need: ["src/outside.js:outsideHandler"] });
  const state = await apply("snapshot", { projectId });
  const retry = lookupGrant => apply("retryRequirement", { taskId: id, projectId, review: "repair", message: "只读核对接口",
    expectedAt: state.tasks.find(t => t.id === id).updatedAt, lookupGrant }, { kick() {} });
  const grant = { confirmed: true, readOnly: ["src/outside.js"], fullstackTokens: 850000 };
  await assert.rejects(retry({ ...grant, confirmed: false }), /确认/);
  await assert.rejects(retry({ ...grant, fullstackTokens: 1000001 }), /限额/);
  await assert.rejects(retry({ ...grant, readOnly: ["../escape"] }), /路径/);
  await retry(grant);
  const job = claim(projectId, id), flow = getFlow(job);
  const resumed = flow.data();
  assert.equal(roleLimit(resumed, "fullstack"), 850000);
  assert.equal(roleLimit(resumed, "review"), f.config.agentTokens);
  assert.equal(roleLimit(resumed, "fullstack", { ...resumed.config, agentTokens: 300000 }), 300000);
  assert.equal(roleLimit(f, "fullstack"), f.config.agentTokens);
  assert.deepEqual(resumed.requirements, f.requirements);
  const reserve = () => reserveBudget(job.path, job, job.id, "fullstack", { provider: "codex", model: "test" }, "lookup");
  // The accounting check must agree with the executor even after the old limit.
  for (let i = 0; i < 5; i++) settleUsage(reserve(), 100000);
  settleUsage(reserve(), 1200);
  assert.equal(flow.data().tokens, 501200);
  assert.equal(flow.data().config.featureTokens, f.config.featureTokens);
  let count = 0;
  await assert.rejects(executeJob({ job, policy: permission(job), guard: start => permission(job, start),
    stage: () => randomUUID(), finishStage() {}, progress() {},
    async ask(_, role, title, task, input) {
      if (count) {
        assert.match(input, /不在授权范围/);
        throw Error("end of authorization check");
      }
      assert.equal(role, "fullstack");
      assert.equal(flow.data().repairs, 0);
      assert.match(input, /function outsideHandler/);
      assert.match(input, /只读：src\/outside.js/);
      count++;
      return JSON.stringify({ edits: [{ path: "src/outside.js", old: "outsideHandler", new: "illegal" }] });
    }
  }, { flow, test() { assert.fail("unauthorized change reached test"); } }), /end of authorization check/);
  assert.equal(count, 1);
  assert.equal(flow.data().repairs, 1);
  assert.match(flow.data().bugs[0].evidence, /不在授权范围/);
  finish(job, "failed", "只读定义禁止写入");
});

test("a stateless follow-up keeps previous contracts and current ranges together", async () => {
  const { f, error } = await fixture("joint", (role, input, n) => {
    assert.equal(role, "fullstack");
    if (n === 1) return { need: ["src/bridge.js:stageRemoval", "src/ui.js:688-710", "src/api.js:1-23"] };
    if (n === 2) return { need: ["src/queue.js:missingHandler", "src/store.js:291-356", "src/handlers.js:actualHandler"] };
    for (const text of ["function stageRemoval", "// ui 688 ", "// api 23 ", "// store 291 ", "function actualHandler"])
      assert.ok(input.includes(text), text);
    return edit;
  });
  assert.equal(error, undefined);
  assert.equal(f.receipts.length, 2);
  assert.equal(f.phase, "AWAITING_ACCEPTANCE");
});

test("a failing test grant is restricted to exact stack paths and carries its setup across a checkpoint", async () => {
  const dir = project("failure-read"), id = randomUUID(), file = "src/legacy.test.js";
  writeFileSync(dir + "/" + file, "// legacy setup marker\n" + rows(115, "fixture") + "\n// failing case");
  execFileSync("git", ["add", file], { cwd: dir });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "legacy"], { cwd: dir });
  const { project: { id: projectId } } = await apply("addProject", { path: dir, name: "Failure" });
  const nop = { kick() {} };
  await apply("saveAutomation", { projectId, confirmed: true, automation: { level: 3, paused: false,
    paths: ["src/app.js"], files: ["src/app.js"], test: "test" } });
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "compatibility", implement: true }, nop);
  const run = async retry => {
    const job = claim(projectId, id), flow = getFlow(job);
    if (!retry) flow.update({ progressWatch: true });
    try {
      const result = await executeJob({ job, policy: permission(job), guard: start => permission(job, start),
        stage: () => randomUUID(), finishStage() {}, progress() {},
        async ask(_, role, title, task, data) {
          if (role === "tl") return JSON.stringify(task.includes('"approved"') ? { approved: true, summary: "ok" } : { brief: title });
          if (role === "arbitrator") return JSON.stringify({ decision: "NO_PROGRESS", reason: "需要核对旧测试" });
          if (role !== "fullstack") return JSON.stringify({ pass: true, evidence: "checked" });
          assert.equal(data.includes("legacy setup marker"), retry);
          if (retry) assert.match(data, /只读：src\/legacy.test.js/);
          return JSON.stringify({ edits: [{ path: "src/app.js", old: retry ? "keep = 301" : "keep = 300",
            new: retry ? "keep = 302" : "keep = 301" }] });
        }
      }, { flow, test: () => retry || { ok: false, log: "not ok 1 - failure\n  location: '/work/repo/src/legacy.test.js:117:1'\n  error: wrong\n  ..." } });
      finish(job, "review", result);
    } catch (e) {
      if (retry || !e.publicReason) throw e;
      finish(job, "failed", e.publicReason);
    }
    return apply("snapshot", { projectId });
  };
  const initial = await run(false);
  assert.deepEqual(reviewInfo(initial.project.governance.flows[0]).missingTests, [file]);
  const retry = readOnly => apply("retryRequirement", { taskId: id, projectId, review: "repair", message: "复核旧用例",
    expectedAt: initial.tasks.find(t => t.id === id).updatedAt, lookupGrant: { confirmed: true, readOnly } }, nop);
  await assert.rejects(retry(["src/another.test.js"]), /确认/);
  await retry([file]);
  const result = await run(true);
  assert.equal(result.project.governance.flows[0].phase, "AWAITING_ACCEPTANCE");
});
