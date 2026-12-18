import { project, log } from "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { apply } from "../src/store.mjs";
import { recoverProgress } from "../src/chat.mjs";
import { connect } from "../src/db.mjs";
import { claim, finish, permission } from "../src/queue.mjs";
import { executeJob } from "../src/executor.mjs";
import { arbitrationDiff, defaults, readFlow } from "../src/flow.mjs";
import { reviewInfo } from "../src/review.mjs";

const db = connect();
async function until(read) {
  for (let i = 0; i < 300; i++) {
    const v = await read();
    if (v) return v;
    await wait(15);
  }
  assert.fail("Timed out waiting for " + read);
}
const snapshot = projectId => apply("snapshot", { projectId });
const noDispatch = { kick() {} };
async function fixture(name, config = {}, size = "feature") {
  const { project: { id: projectId } } = await apply("addProject", { name, path: project(name) });
  await apply("saveAutomation", { projectId, confirmed: true, automation: {
    level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test" } });
  await apply("saveGovernance", { projectId, config });
  const id = randomUUID(), title = "项目选择与重启恢复";
  await apply("submitRequirement", { workflowVersion: 3, projectId, title, id, implement: true, size }, noDispatch);
  const read = () => readFlow(db, projectId, id);
  const calls = [], checks = [];
  async function run(answer, outcome) {
    const job = claim(projectId, id);
    try {
      const report = await executeJob({ job, policy: permission(job), guard: start => permission(job, start),
        stage: () => randomUUID(), finishStage() {}, progress() {},
        async ask(_, role, title, task, data) {
          if (role === "tl" && !task.includes('"approved"')) return JSON.stringify({ brief: title, acceptance: ["恢复上次项目"] });
          calls.push({ role, data });
          return JSON.stringify(answer(role, data) ?? (role === "tl" ? { approved: true, summary: "通过" } : { pass: true, evidence: "已核验" }));
        }
      }, { testKey: name, test() { checks.push(read().codeVersion); return outcome ?? { ok: true, summary: "tests passed" }; } });
      finish(job, "review", report);
    } catch (e) {
      if (!e.publicReason) throw e;
      finish(job, "failed", e.publicReason);
    }
    return read();
  }
  return { id, projectId, read, run, calls, checks };
}
const edit = n => ({ edits: [{ path: "src/app.js", old: "keep = " + n, new: "keep = " + (n + 1) }] });
const reject = { pass: false, issue: "持久化", evidence: "预填模拟没有证明跨进程恢复", checks: ["切换到 B 后退出重开，确认只显示 B"] };
const progress = { decision: "FIX_REQUIRED", progress: true, reason: "旧故障已消除，现仅缺一项边界", nextStep: "增加边界断言" };

test("arbitration sees late UI changes even when a large test dominates the patch", () => {
  const store = "diff --git a/src/store.mjs b/src/store.mjs\n+persist()\n";
  const tests = "diff --git a/test/nav.mjs b/test/nav.mjs\n" + "+assert()\n".repeat(2000) + "+restart()\n";
  const ui = "diff --git a/ui/app.jsx b/ui/app.jsx\n+restoreRecent()\n+rememberProject()\n";
  assert.equal(arbitrationDiff(store + ui), store + ui);
  const excerpt = arbitrationDiff(store + tests + ui);
  assert.ok(excerpt.length <= 6000);
  assert.ok(excerpt.startsWith(store) && excerpt.endsWith(ui));
  assert.match(excerpt, /test\/nav.mjs[\s\S]+差异节选[\s\S]+restart/);
  assert.equal(arbitrationDiff(undefined), undefined);
});

test("partial test evidence reaches arbitration separately without crediting a failed gate", async () => {
  const f = await fixture("partial", { maxRepairs: 1 });
  let n = 300;
  const partial = "tests 97 · pass 96 · fail 1\n· restore after restart passed";
  const end = await f.run((role, data) => {
    if (role === "fullstack") return edit(n++);
    if (role === "arbitrator") {
      const last = data.history.at(-1);
      assert.equal(last.failedRunSummary, partial);
      assert.deepEqual(last.passed, ["implementation"]);
      assert.doesNotMatch(last.evidence, /restore after restart/);
      return { decision: "NO_PROGRESS", progress: false, reason: "同一用例仍失败" };
    }
  }, { ok: false, log: "not ok 21 - opens different project", partial });
  assert.equal(end.phase, "NEEDS_HUMAN_REVIEW");
  assert.equal(end.decisions.at(-1).decision, "NO_PROGRESS");
  assert.equal(end.gates.at(-1).pass, false);
});

test("real detached chat entrypoint settles messages and does not leave a pending reply", async () => {
  const { project: p } = await apply("addProject", { name: "Chat", path: project("detached") });
  await apply("sendChat", { projectId: p.id, text: "帮我加一个导出功能" });
  const reply = await until(async () => {
    const m = (await snapshot(p.id)).chat.at(-1);
    return m?.state !== "pending" && m;
  });
  assert.equal(reply.state, "done", reply.text);
  assert.equal(reply.proposal.title, "导出日报");
});

test("the eighth repair is a threshold, then every additional repair requires fresh progress", async () => {
  const f = await fixture("eight", { maxRepairs: 8, maxReviews: 20, maxNoProgress: 20, maxDisputes: 20, maxBugFixes: 20 });
  assert.equal(f.read().config.featureTokens, 1000000);
  let changes = 0, reviews = 0;
  const result = await f.run((role, data) => {
    if (role === "fullstack") return edit(300 + changes++);
    if (role === "review" && ++reviews <= 10) return { pass: false, evidence: "移除阻塞 " + reviews };
    if (role === "arbitrator") {
      assert.match(data.lastRepairDiff, /keep = /);
      assert.ok(data.history.length >= 2);
      return progress;
    }
  });
  assert.equal(result.phase, "AWAITING_ACCEPTANCE", result.reason);
  assert.deepEqual(result.decisions.map(d => d.round), [8, 9]);
  assert.equal(result.repairs, 10);
  assert.equal(result.reviews, 11);
  assert.equal(f.checks.length, 11);
  assert.equal(f.calls.filter(c => c.role === "arbitrator").length, 2);
  assert.ok(result.gates.every(g => g.pass && g.codeVersion === result.codeVersion));
});

async function blocked(name, verdict) {
  const f = await fixture(name, { maxRepairs: 1 });
  let n = 300;
  const result = await f.run(role => {
    if (role === "fullstack") return edit(n++);
    if (role === "tester") return reject;
    if (role === "arbitrator") return verdict;
  });
  assert.equal(result.phase, "NEEDS_HUMAN_REVIEW", result.reason);
  assert.equal(n, 302);
  return f;
}
test("a non-progress verdict pauses, explicit evidence reruns the same tree and every independent gate", async () => {
  const f = await blocked("evidence", { decision: "NO_PROGRESS", progress: false, reason: "重复模拟，缺真实证据", nextStep: "请提供实际重启记录" });
  const { projectId, id } = f, before = f.read();
  const task = (await snapshot(projectId)).tasks.find(t => t.id === id);
  const retry = (review, message, expectedAt = task.updatedAt) =>
    apply("retryRequirement", { projectId, taskId: id, expectedAt, message, review }, noDispatch);
  for (const args of [[undefined, ""], ["skip", "直接发布"], ["verify", " "], ["verify", "无效", "stale"]])
    await assert.rejects(retry(...args));
  assert.equal(f.read().phase, "NEEDS_HUMAN_REVIEW");
  await retry("verify", "重启后只显示 B");
  const at = f.calls.length;
  const result = await f.run(() => {});
  assert.equal(result.phase, "AWAITING_ACCEPTANCE", result.reason);
  assert.equal(result.codeVersion, before.codeVersion);
  assert.equal(result.repairs, 1);
  assert.equal(f.checks.length, 3);
  assert.equal(f.checks[2], f.checks[1]);
  assert.deepEqual(f.calls.slice(at).map(c => c.role), ["tester", "review", "tl"]);
  assert.ok(f.calls.slice(at).every(c => c.data.includes("重启后只显示 B")));
  assert.ok(result.bugs.every(b => b.status === "VERIFIED"));
});

test("same tree and identical failure cannot be waved through as progress by an arbitrator", async () => {
  const f = await fixture("loop", { maxRepairs: 1 });
  const result = await f.run(role => role === "fullstack" ? { edits: [] } : progress);
  assert.equal(result.phase, "NEEDS_HUMAN_REVIEW");
  assert.equal(result.decisions.at(-1).decision, "LOOP");
  assert.equal(result.repairs, 1);
  assert.equal(reviewInfo(result).canVerify, false);
});

test("old failed gate explains what to verify and separates an earlier ruling", () => {
  const f = { phase: "NEEDS_HUMAN_REVIEW", reason: "仲裁后修复未通过，需人工复核", activeBug: "b", codeVersion: "new",
    bugs: [{ id: "b", status: "OPEN", codeVersion: "new" }],
    decisions: [{ bugId: "b", codeVersion: "old", reason: "请确认上限" }],
    gates: [{ name: "tester", pass: false, codeVersion: "new", evidence: "补验：真实重启保留选择。\n补验：核对实际复制。" }] };
  const info = reviewInfo(f);
  assert.deepEqual(info.items, ["真实重启保留选择。", "核对实际复制。"]);
  assert.equal(info.name, "独立测试");
  assert.equal(info.current, false);
  assert.doesNotMatch(info.reason, /请确认上限/);
  assert.equal(reviewInfo({ ...f, shared: true }), undefined);
});

const question = "我最新的任务现在进度卡在哪里了";
test("both decision center and local PM reply lead to an actionable review, then repair and independent validation", async t => {
  const f = await blocked("dialog", { decision: "NO_PROGRESS", progress: false, reason: "重复模拟，缺真实证据", nextStep: "请提供实际重启记录" });
  const { projectId } = f;
  const w = new JSDOM('<div id="root"></div>', { runScripts: "outside-only", url: "http://localhost/" }).window;
  t.after(() => w.close());
  w.HTMLElement.prototype.scrollTo = w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  let launched = 0;
  w.desk = (method, payload) => apply(method, { projectId, ...payload }, { kick() {}, chat() { launched++; } });
  const find = selector => w.document.querySelector(selector);
  const button = title => [...w.document.querySelectorAll("button")].find(b => b.textContent.trim() === title);
  w.eval(readFileSync(new URL("../dist/app.js", import.meta.url), "utf8"));
  for (const title of ["执行治理", "决策中心"]) (await until(() => button(title))).click();
  (await until(() => find(".gov-decision .gov-actions button.primary"))).click();
  const panel = await until(() => find(".human-review"));
  assert.match(panel.textContent, /待人工复核 · 独立测试/);
  assert.match(panel.textContent, /实际重启记录/);
  assert.match(panel.textContent, /切换到 B/);
  assert.equal(panel.querySelector("textarea").required, true);
  assert.deepEqual([...panel.querySelector("select").options].map(o => o.value), ["repair", "verify"]);
  find("dialog footer button").click();
  (await until(() => button("PM 对话"))).click();
  const box = await until(() => find(".chat-compose textarea"));
  Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box, question);
  box.dispatchEvent(new w.Event("input", { bubbles: true }));
  const ledger = () => existsSync(log) ? readFileSync(log, "utf8") : "";
  const before = ledger();
  (await until(() => find(".chat-compose button.primary:enabled"))).click();
  const reply = await until(() => find(".chat-bubble.lead.done"));
  assert.equal(launched, 0);
  assert.equal(ledger(), before);
  assert.match(reply.textContent, /卡在独立测试/);
  assert.match(reply.textContent, /进入人工复核/);
  reply.querySelector("button").click();
  const input = await until(() => find(".human-review textarea"));
  input.value = "请用本机数据库保存选择并重启验证";
  button("提交复核并继续").click();
  await until(() => f.read().phase === "CREATED");
  assert.equal(f.read().reviewRequest.message, input.value);
  const at = f.calls.length;
  const result = await f.run(role => role === "fullstack" ? edit(302) : undefined);
  assert.equal(result.phase, "AWAITING_ACCEPTANCE", result.reason);
  assert.equal(result.repairs, 2);
  assert.equal(result.progressWatch, true);
  assert.deepEqual(f.calls.slice(at).map(c => c.role), ["fullstack", "tester", "review", "tl"]);
  assert.ok(f.calls[at].data.includes(input.value));
});

test("recover only pending local progress questions, without re-sending unrelated chat", async () => {
  const { projectId, id } = await fixture("recover");
  const add = db.prepare("INSERT INTO chats(project,id,role,kind,text,state,at) VALUES(?,?,?,'message',?,?,?)");
  const now = Date.now();
  db.prepare("UPDATE changes SET data=json_set(data,'$.at',?) WHERE project=?").run(new Date(now - 600000).toISOString(), projectId);
  for (const [i, text] of ["讨论一下进度条怎么设计", question].entries()) {
    add.run(projectId, randomUUID(), "user", text, "done", new Date(now - 400000 + i * 2).toISOString());
    add.run(projectId, randomUUID(), "tl", "", "pending", new Date(now - 399999 + i * 2).toISOString());
  }
  recoverProgress(db);
  const rows = db.prepare("SELECT * FROM chats WHERE project=? AND role='tl' ORDER BY at").all(projectId);
  assert.equal(rows[0].state, "pending");
  assert.equal(rows[1].state, "done");
  assert.equal(rows[1].ref, id);
  assert.match(rows[1].text, /本机补答/);
});

test("complex tasks are capped, explicit smaller budgets remain effective, malformed judgments cannot continue", async () => {
  const f = await fixture("complex", { maxReviews: 1 }, "complex");
  assert.equal(f.read().config.featureTokens, defaults.featureTokens);
  assert.equal(defaults.featureTokens, 1000000);
  await assert.rejects(apply("saveGovernance", { projectId: f.projectId, config: { featureTokens: 1000001 } }));
  const small = await fixture("small", { featureTokens: 150000 }, "ui");
  assert.equal(small.read().config.featureTokens, 90000);
  const result = await f.run(role => {
    if (role === "fullstack") return edit(300);
    if (role === "review") return reject;
    if (role === "arbitrator") return { decision: "FIX_REQUIRED", reason: "没有对比证据" };
  });
  assert.equal(result.phase, "NEEDS_HUMAN_REVIEW", result.reason);
  assert.equal(result.repairs, 0);
  assert.equal(result.decisions[0].progress, false);
  assert.ok(reviewInfo(result).items.includes(reject.checks[0]));
});

test("migration raises the old default, preserves customized limits, thresholds and frozen usage", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { root } = await import("./setup.mjs");
  const { execFileSync } = await import("node:child_process");
  const local = new DatabaseSync(root + "/desk.sqlite");
  local.exec("CREATE TABLE limits3(project TEXT PRIMARY KEY,json TEXT NOT NULL); PRAGMA user_version=5");
  const put = local.prepare("INSERT INTO limits3 VALUES(?,?)");
  put.run("default", JSON.stringify({ featureTokens: 600000, maxRepairs: 8, maxArbitrations: 1 }));
  put.run("custom", JSON.stringify({ featureTokens: 450000 }));
  local.exec("CREATE TABLE flows3(project TEXT,id TEXT,json TEXT NOT NULL,PRIMARY KEY(project,id))");
  const old = JSON.stringify({ id: "paused", config: { featureTokens: 600000 }, tokens: 409827, repairs: 6 });
  local.prepare("INSERT INTO flows3 VALUES('default','paused',?)").run(old);
  local.close();
  const src = new URL("../src/db.mjs", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", "import {connect} from " + JSON.stringify(src) + ";connect()"],
    { env: { ...process.env, AGENT_DESK_HOME: root } });
  const migrated = new DatabaseSync(root + "/desk.sqlite", { readOnly: true });
  const limits = id => JSON.parse(migrated.prepare("SELECT json FROM limits3 WHERE project=?").get(id).json);
  assert.equal(limits("default").featureTokens, 1000000);
  assert.equal(limits("default").maxRepairs, 8);
  assert.equal(limits("custom").featureTokens, 450000);
  assert.equal(migrated.prepare("SELECT json FROM flows3").get().json, old);
  migrated.close();
});

test("arbitrator failure still presents a concrete review instead of a blind retry", async () => {
  const f = await blocked("invalid-arbiter", {});
  assert.match(reviewInfo(f.read()).reason, /未取得有效/);
  assert.ok(reviewInfo(f.read()).items.includes(reject.checks[0]));
});
