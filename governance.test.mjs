import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { reserveBudget, settleUsage, readFlow, getFlow, estimateTokens } from "./governance.mjs";
const exec = promisify(execFile);
const root = realpathSync(mkdtempSync(join(tmpdir(), "desk3-meter-")));
process.env.AGENT_DESK_SAMPLE_ROOT = root;
process.env.AGENT_DESK_HOME = join(root, "home");
const { apply, connect } = await import("./store.mjs");
const queue = await import("./queue.mjs");
const db = connect();
const projectId = (await apply("snapshot")).project.id;
const action = (name, params) => apply(name, { projectId, ...params }, { kick() {} });
const configure = (config) => action("saveGovernance", { config });
const route = { provider: "claude", model: "mock" };
async function start() {
  const id = randomUUID();
  await action("submitRequirement", { title: "demo", id });
  return queue.claim(projectId, id);
}
test.after(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});
test("two independent processes cannot reserve the last tokens twice", async () => {
  await configure({ projectTokens: 5000 });
  const script = `import {reserveBudget} from './governance.mjs';
 try{reserveBudget(process.env.AGENT_DESK_SAMPLE_ROOT,null,process.argv[1],'tl',{provider:'codex',model:'demo'},'one');console.log('yes')}
 catch(e){if(!e.message.includes('项目预算'))throw e;console.log('no')}`;
  const results = await Promise.all(
    [1, 2].map((i) =>
      exec(process.execPath, ["--input-type=module", "-e", script, "call-" + i]),
    ),
  );
  assert.deepEqual(results.map((r) => r.stdout.trim()).sort(), ["no", "yes"]);
});
test("missing usage, stale leases, account changes and explicit recovery retain counters", async () => {
  await configure({ maxCalls: 1, usdPerMillion: 5 });
  const j = await start();
  const r = reserveBudget(root, j, j.id, "tl", route, "one");
  settleUsage(r);
  settleUsage(r, 1);
  assert.throws(
    () => reserveBudget(root, j, j.id, "review", { ...route, account: "secondary" }, "two"),
    /次数/,
  );
  queue.finish(j, "failed", "stop");
  const before = readFlow(db, projectId, j.id);
  assert.equal(before.phase, "BUDGET_EXHAUSTED");
  assert.equal(before.calls, 1);
  assert.ok(before.tokens >= 4000);
  const status = await action("snapshot");
  const retry = () =>
    action("retryRequirement", {
      taskId: j.id,
      expectedAt: status.tasks.find((t) => t.id === j.id).updatedAt,
      message: "",
    });
  await assert.rejects(retry(), /追加预算/);
  await configure({ maxCalls: 2 });
  await retry();
  const next = queue.claim(projectId, j.id);
  assert.throws(() => getFlow(j), /失效/);
  settleUsage(
    reserveBudget(root, next, next.id, "tl", { ...route, account: "secondary" }, "two"),
    100,
  );
  assert.equal(getFlow(next).data().tokens, before.tokens + 100);
  assert.equal(getFlow(next).data().calls, 2);
  queue.finish(next, "review", "analysis");
  assert.equal(readFlow(db, projectId, j.id).delivery, "已分析");
});
test("locked scope, state graph, cancellation and Git ceilings", async () => {
  await configure({});
  const j = await start(),
    f = getFlow(j);
  assert.throws(() => f.step("COMPLETED"), /无效/);
  f.step("LOCKED", { requirements: [{ brief: "x", version: 1, locked: true }] });
  assert.throws(
    () => f.update({ requirements: [{ brief: "y", version: 1, locked: true }] }),
    /覆盖/,
  );
  writeFileSync(join(root, ".agentdesk/governance.yaml"), "featureTokens: 3000\n");
  assert.throws(() => reserveBudget(root, j, j.id, "tl", route, "123"), /需求预算/);
  await action("cancelFeature", { taskId: j.id });
  assert.equal(readFlow(db, projectId, j.id).phase, "CANCELLED");
  assert.throws(() => f.step("DEVELOPING"));
  assert.equal(queue.claim(projectId, j.id), null);
  writeFileSync(join(root, ".agentdesk/governance.yaml"), "# defaults\n");
});
test("cost estimates cannot turn missing provider pricing into zero", async () => {
  await assert.rejects(configure({ maxUSD: 1 }), /估价/);
  await configure({ maxUSD: 0.001, usdPerMillion: 3 });
  const j = await start();
  assert.throws(() => reserveBudget(root, j, j.id, "tl", route, "call"), /费用/);
  queue.finish(j, "failed", "insufficient");
  assert.equal(readFlow(db, projectId, j.id).calls, 0);
});
test("provider overrun on last response blocks delivery despite remaining feature budget", async () => {
  await configure({ agentTokens: 5000 });
  const j = await start();
  const call = reserveBudget(root, j, j.id, "tl", route, "one");
  settleUsage(call, 5100);
  assert.throws(() => queue.finish(j, "review", "ok"), /暂停交付/);
  queue.finish(j, "failed", "paused");
  assert.equal(readFlow(db, projectId, j.id).phase, "BUDGET_EXHAUSTED");
});
test("MCP reads the committed project during a concurrent web write",async()=>{
 db.exec("BEGIN IMMEDIATE");
 try{
 const data=await action("projectContext");
 assert.equal(data.project.id,projectId);
 assert.equal(data.project.agents.length,10);
 } finally{db.exec("ROLLBACK")}
});
test("one oversized request names its size and does not exhaust the requirement", async () => {
  await configure({});
  assert.equal(estimateTokens("a".repeat(35)), 10);
  assert.equal(estimateTokens("任务看板"), 4);
  const j = await start();
  assert.throws(
    () => reserveBudget(root, j, j.id, "fullstack", route, "x".repeat(300000)),
    /单次请求约 [\d,]+ Token，超过单次请求上限 60,000 Token/,
  );
  assert.equal(getFlow(j).data().exhausted, undefined);
  settleUsage(reserveBudget(root, j, j.id, "tl", route, "small"), 100);
  queue.finish(j, "failed", "请缩小上下文");
  assert.equal(readFlow(db, projectId, j.id).phase, "NEEDS_HUMAN_REVIEW");
});
