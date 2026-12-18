import { project, log } from "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { applyClient, apply } from "../src/store.mjs";
import { runWorker } from "../src/worker.mjs";
import { decide, parsePlan, freeze, consume, sessionFor } from "../src/contracts.mjs";
import { routingKey } from "../src/catalog.mjs";

async function start(scenario, level = 3) {
  writeFileSync(log + ".v7", scenario);
  const path = project(scenario), id = randomUUID();
  const projectId = (await apply("addProject", { name: scenario, path })).project.id;
  const send = (action, args = {}) => applyClient(action, { projectId, ...args }, { kick() {} });
  const config = { level, paths: ["src"], files: ["src/app.js"], test: "test", paused: false };
  const setup = await send("saveAutomation", { automation: config, confirmed: true });
  const settings = { ...setup.project.workflow, target: scenario === "preview" ? "web" : "workspace", merged: scenario === "merge" };
  await send("saveWorkflow", { settings, revision: settings.revision, confirmed: true });
  const view = async () => {
    const s = await send("snapshot");
    const f = s.project.governance.flows.find(f => f.id === id);
    const task = s.tasks.find(t => t.id === id);
    const v = f.v7;
    const base = { taskId: id, expectedAt: task.updatedAt, planRevision: v.planRevision, candidateId: v.candidate?.id };
    return { f, task, v, base, agents: s.project.agents, decide: (decision, message) => send("workflowDecision", { ...base, decision, message }),
      accept: () => send("updateTask", { ...base, status: "done" }) };
  };
  const run = async (deps) => { await runWorker(projectId, id, deps); return view(); };
  await send("submitRequirement", { id, title: "调整条数", size: "feature", implement: true, workflowVersion: 3 });
  const plan = await run();
  assert.equal(plan.v.state, scenario === "clarify" ? "question" : "confirm", plan.task.result);
  assert.equal(plan.v.tickets.length, 0);
  assert.equal(plan.f.codeVersion, undefined);
  return { plan, send, run, view, path, config };
}
const trial = ({ v, task }) => assert.equal(v.state, "trial", task.result);
test("v7 public submission awaits confirmation and independently validates before acceptance", async () => {
  const { plan, run, path, send, view } = await start("normal");
  await assert.rejects(send("retryRequirement", plan.base), /单向/);
  await plan.decide("confirm");
  await assert.rejects(plan.decide("confirm"));
  const result = await run();
  trial(result);
  assert.deepEqual(result.f.gates.map(g => g.name), ["implementation", "npm:test", "tester", "review", "tl"]);
  assert.equal(result.v.tickets[0].outcome, "通过");
  assert.ok(result.v.suiteHistory[0].cases[0].expected);
  assert.equal(result.v.suiteHistory[0].cases[0].code, undefined);
  assert.match(readFileSync(join(path, "src/app.js"), "utf8"), /keep = 300/);
  assert.match(readFileSync(join(result.f.workspace, "src/app.js"), "utf8"), /keep = 301/);
  await assert.rejects(send("updateTask", { ...result.base, candidateId: "old", status: "done" }), /失效/);
  await result.accept();
  assert.equal((await view()).task.status, "done");
  await assert.rejects(result.accept());
});

test("v7 one-way repair, repeated failure, missing proof and balanced risk", async () => {
  for (const scenario of ["repair", "repeat", "proof", "risk"]) {
    const { plan, run } = await start(scenario);
    await plan.decide("confirm");
    const result = await run();
    const { v, task } = result;
    if (scenario === "repeat") {
      assert.equal(v.state, "paused");
      assert.match(task.result, /同一缺陷/);
      assert.equal(v.tickets.length, 2);
      continue;
    }
    trial(result);
    assert.equal(v.sessions.length, 1);
    if (scenario === "risk") {
      assert.deepEqual(v.issues.map(i => i.status), ["defer", "backlog"]);
      assert.equal(v.tickets.length, 1);
    } else {
      assert.deepEqual(v.tickets.map(t => t.id), ["T1", scenario === "proof" ? "V1" : "B1"]);
      assert.equal(v.tickets[0].outcome, scenario === "proof" ? "未验证" : "未通过");
      assert.equal(v.operations.filter(o => o.name === "DEVELOP").length, scenario === "proof" ? 1 : 2);
    }
  }
});

test("v7 clarification, refusal and model settings retain history", async () => {
  const { plan, run, send } = await start("clarify");
  await plan.decide("refine", "301");
  const refined = await run();
  assert.equal(refined.v.planRevision, 2);
  await refined.decide("confirm");
  const first = await run();
  trial(first);
  const a = first.agents.find(a => a.id === "fullstack");
  await send("saveAgent", { agent: { ...a, model: "GPT-6.3 Astra", provider: "OpenAI", effort: "high" },
    expectedRoute: routingKey(a), syncDispatch: true });
  await first.decide("reject", "切换列表后显示不足");
  await assert.rejects(first.accept());
  const second = await run();
  trial(second);
  assert.equal(second.v.sessions.length, 2);
  assert.notEqual(first.v.verified, second.v.verified);
  assert.ok(second.v.remaining < first.v.remaining);
  assert.equal(second.v.candidates.length, 1);
  await assert.rejects(first.accept());
});

test("v7 low-risk merged work uses the planning model while tester remains separate", async () => {
  const { plan, run } = await start("merge");
  await plan.decide("confirm");
  const result = await run();
  trial(result);
  const ops = result.v.operations;
  assert.equal(ops.find(o => o.name === "PLAN").model, ops.find(o => o.name === "DEVELOP").model);
  assert.equal(ops.find(o => o.name === "TEST").role, "tester");
  assert.equal(result.v.sessions.length, 1);
});

test("v7 no silent acceptance without execution, after tampering, or after revocation", async () => {
  for (const name of ["l2", "tamper", "revoke"]) {
    const { plan, run, send, config } = await start(name, name === "l2" ? 2 : 3);
    await plan.decide("confirm");
    const t = await run();
    if (name === "l2") assert.equal(t.v.state, "unverified", t.task.result);
    else {
      trial(t);
      if (name === "tamper") writeFileSync(join(t.f.workspace, "src/app.js"), "changed");
      else await send("saveAutomation", { automation: { ...config, paused: true } });
    }
    await assert.rejects(t.accept());
  }
});

test("v7 preview serves the exact artifact, opening is separate from signing", async () => {
  const { plan, run, send, view } = await start("preview");
  await plan.decide("confirm");
  const result = await run();
  trial(result);
  const { url } = await send("openPreview", { ...result.base, platform: "web" });
  assert.match(url, /^http:\/\/127\.0\.0\.1:/);
  assert.match(await (await fetch(url)).text(), /Verified preview/);
  assert.equal((await view()).v.state, "trial");
  await result.accept();
  await assert.rejects(send("openPreview", { ...result.base, platform: "web" }));
});

test("v7 rejects dependency cycles, missing coverage, invalid budgets and risk downgrades", () => {
  assert.throws(() => parsePlan({ goal: "a", lowRisk: true, must: ["a"], checklist: ["a"],
    parts: [{ needs: [2], items: [1], reason: "dependency" }, {}] }, { target: "web" }));
  assert.throws(() => freeze({ cases: [] }, { must: ["a"] }));
  for (const remaining of [0, "12", null, Infinity]) assert.throws(() => consume({ remaining, operations: [] }, "test"));
  const ledger = { operationLimit: 2, remaining: 2, operations: [] };
  consume(ledger, "test");
  ledger.remaining++;
  assert.throws(() => consume(ledger, "test"), /账本/);
  for (const level of ["P0", "P1"]) assert.equal(decide({ level }, { status: "defer" }, "fast").status, "fix");
  const v = { sessions: [] }, route = { provider: "codex", model: "gpt-6.3-astra" };
  sessionFor(v, route).characters = 96000;
  assert.equal(sessionFor(v, route).id, "D2");
});

test("v7 prioritizes a confirmed defect over missing evidence and freezes only its regression", async () => {
  const { plan, run } = await start("mixed");
  await plan.decide("confirm");
  const result = await run();
  trial(result);
  assert.deepEqual(result.v.tickets.map(t => t.id), ["T1", "B1"]);
  assert.equal(result.v.tickets[0].outcome, "未通过");
  assert.equal(result.v.suiteHistory[1].cases[0].issue, "I1");
  assert.equal(result.v.issues[0].resolvedBy, "B1");
});

test("v7 verifies only missing cases on the same candidate and stops a repeated gap", async () => {
  for (const scenario of ["partial", "no-proof"]) {
    const { plan, run } = await start(scenario);
    await plan.decide("confirm");
    const result = await run(), [first, proof] = result.v.tickets;
    assert.equal(result.v.tickets.length, 2, result.task.result);
    assert.equal(first.version, proof.version);
    assert.equal(result.v.operations.filter(o => o.name === "DEVELOP").length, 1);
    if (scenario === "partial") {
      trial(result);
      assert.deepEqual(proof.missing, ["C2"]);
      assert.deepEqual(proof.verdicts[0].results.map(r => r.id), ["C2"]);
    } else {
      assert.equal(result.v.state, "paused");
      assert.match(result.task.result, /验证缺口/);
    }
  }
});

test("v7 serial dependencies share one developer session and recheck the entire integrated candidate", async () => {
  const { plan, run } = await start("split");
  await plan.decide("confirm");
  const result = await run();
  trial(result);
  const [t1, t2] = result.v.tickets;
  assert.equal(t1.session, t2.session);
  assert.equal(result.v.sessions.length, 1);
  assert.equal(result.v.suiteHistory.length, 1);
  assert.notEqual(t1.version, t2.version);
  assert.equal(t1.verdicts[0].results.length, 1);
  assert.equal(t2.verdicts[0].results.length, 2);
  assert.ok(result.f.gates.every(g => g.version === t2.version));
});

test("v7 stops on unchanged failed checks and keeps the baseline immutable", async () => {
  const { plan, run, path } = await start("same-failure");
  await plan.decide("confirm");
  let attempts = 0;
  const result = await run({ test: async (_cwd, _name, _signal, _image, suite) => {
    if (!suite) return { ok: true, log: "baseline" };
    return { ok: false, log: "not ok " + (++attempts) + " - item count" };
  } });
  assert.equal(attempts, 2);
  assert.equal(result.v.state, "paused");
  assert.match(result.task.result, /实质进展/);
  assert.equal(result.v.tickets.length, 1);
  assert.equal(result.v.tickets[0].checks.length, 2);
  assert.match(readFileSync(join(path, "src/app.js"), "utf8"), /keep = 300/);
});

test("v7 simultaneous claims and cancellation discard a late test result", async () => {
  const { plan, run, send, view } = await start("cancel");
  await plan.decide("confirm");
  let checks = 0;
  const deps = { test: async () => {
    checks++;
    await send("cancelFeature", { taskId: plan.base.taskId });
    return { ok: true, log: "late" };
  } };
  await Promise.all([run(deps), run(deps)]);
  const { v } = await view();
  assert.equal(checks, 1);
  assert.equal(v.state, "cancelled");
  assert.equal(v.tickets.length, 0);
  assert.equal(v.operations.filter(o => o.name === "DEVELOP").length, 0);
});

test("v7 a safe build retry requires fresh evidence and keeps the same verified code and ledger", async () => {
  const { plan, run } = await start("rebuild");
  await plan.decide("confirm");
  const failed = await run({ prepare: () => { throw Object.assign(new Error("offline"), { safePreparation: true }); } });
  assert.equal(failed.v.state, "unverified", failed.task.result);
  await assert.rejects(failed.decide("prepare", ""));
  await failed.decide("prepare", "构建工具已恢复");
  const result = await run();
  trial(result);
  assert.equal(result.v.verified, failed.v.verified);
  assert.equal(result.f.calls, failed.f.calls);
  assert.ok(result.v.remaining < failed.v.remaining);
  assert.equal(result.v.operations.filter(o => o.name === "DEVELOP").length, 1);
});

test("source requests keep first lines and stop A→B→A or a third supplement before dispatch", async () => {
  for (const [name,n,reason] of [["repeat-source",2,/重复索取/], ["quota-source",3,/两次上限/]]) {
    const {plan, run}=await start(name);
    await plan.decide("confirm");
    const result=await run(), calls=result.v.operations.filter(o=>o.name==="FREEZE");
    assert.equal(result.v.state,"paused");
    assert.match(result.task.result,reason);
    assert.equal(calls.length,n);
    assert.equal(calls[0].newLines,5);
    assert.ok(calls[1].materials.files[0].ranges.some(([a,b])=>a===1 && b>=3));
    assert.ok(calls[1].materials.files[0].ranges.some(([a,b])=>a===90&&b===94 || a===50&&b===54));
    assert.equal(result.v.sourceIndex,undefined);
    assert.equal(result.f.codeVersion,undefined);
  }
});
test("preflight keeps the last packet, proposed edits and original failure without restarting retrieval", async () => {
  for(const scenario of ["preflight-pass","preflight-more"]){
    const {plan,run}=await start(scenario);
    await plan.decide("confirm");
    let count=0;
    const result=await run({test:async()=>++count===2?{ok:false,log:"not ok 1 - original failure"}:{ok:true,log:"ok 1 - keep"}});
    const ops=result.v.operations.filter(o=>o.name==="DEVELOP");
    assert.equal(ops.length,4,result.task.result);
    assert.equal(ops[3].materials.hash,ops[2].materials.hash);
    assert.equal(ops[3].materials.retryOf,ops[2].number);
    assert.equal(ops[2].materials.round,1);
    assert.equal(JSON.stringify(result.v).includes("bad anchor"),false);
    if(scenario==="preflight-pass")trial(result);
    else {assert.equal(result.v.state,"paused");assert.match(result.task.result,/停止重复补料/);}
  }
});
test("source range budget coalesces fragmented requests without repeating excerpts or widening access", async () => {
  const {sourceBank}=await import("../src/materials.mjs");
  const path="src/app.js", cwd=project("many-spans");
  const bank=sourceBank({cwd,index:new Map([[path,"blob"]]),paths:[path],question:"test",guard(){},persist(){}});
  const seed=await bank.stage("FREEZE",[path],1200);
  const first=await seed.snapshot();
  assert.ok(first.receipt.characters<1200);
  const request=Array.from({length:12},(_,i)=>path+":"+(10*i+1)+"-"+(10*i+12));
  await assert.rejects(seed.supplement([...request,"outside.js:2-5"]),/授权索引/);
  await assert.rejects(seed.supplement([path+":4-1"]),/行号/);
  await assert.rejects(seed.supplement(Array(65).fill(path+":50-55")),/64/);
  assert.ok(await seed.supplement(request)>0);
  const next=await seed.snapshot();
  assert.equal(next.receipt.partial,true);
  assert.ok(next.receipt.characters<=1200 && next.receipt.characters>first.receipt.characters);
  assert.equal(next.shown[0].content.split("const keep = 300").length,2);
  await assert.rejects(seed.supplement(request.reverse()),/重复索取/);
});
test("pre-write recovery preserves confirmed scope, failed T1, budgets and idempotency", async () => {
  const { plan,run,send }=await start("recover-source");
  await plan.decide("confirm");
  const f=await run();
  assert.equal(f.v.resumable,true,f.task.result);
  await assert.rejects(f.decide("resume",""));
  await assert.rejects(f.decide("resume","../evil:1-2"));
  await assert.rejects(send("workflowDecision",{...f.base,decision:"resume",installedBuild:"forged"}));
  await f.decide("resume","src/app.js:42-47");
  await assert.rejects(f.decide("resume","src/app.js:42-47"));
  const after=await run();
  trial(after);
  assert.equal(after.v.planHash,f.v.planHash);
  assert.equal(after.v.operations.filter(o=>o.name==="PLAN").length,1);
  assert.equal(after.v.sessions.length,1);
  assert.equal(after.v.tickets[0].outcome,"未验证");
  assert.equal(after.v.tickets[1].resumes,"T1");
  assert.ok(after.f.tokens>f.f.tokens && after.v.remaining<f.v.remaining);
  assert.equal(after.v.restarts[0].tokens,f.f.tokens);
});

test("recovery identifies the requested build even after an earlier local recovery", async () => {
  const {recoveryKey}=await import("../src/queue.mjs");
  const initial=recoveryKey(undefined,"old",[]);
  assert.equal(recoveryKey("old",undefined,[]),initial);
  assert.notEqual(recoveryKey("old","new",[]),initial);
  assert.equal(recoveryKey("old","new",[]),recoveryKey("new",undefined,[]));
});
test("a stale self checkout stops before planning; verified local snapshot cannot push under L4", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, copyFileSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const { sourceManifest } = await import("../src/build-source.mjs");
  const { root } = await import("./setup.mjs");
  const path=join(root,"local-build"),id=randomUUID(),manifest=sourceManifest(process.cwd());
  writeFileSync(log+".v7","local-build");
  for (const file of Object.keys(manifest.files)) {
    mkdirSync(dirname(join(path,file)),{recursive:true});
    copyFileSync(file,join(path,file));
  }
  const git=(...args)=>execFileSync("git",["-c","user.name=test","-c","user.email=test@localhost",...args],{cwd:path});
  git("init","-q","-b","main");
  git("remote","add","origin","https://github.com/Example/desk.git");
  git("add","package.json","ui/app.jsx");
  git("commit","-qm","prior");
  const projectId=(await apply("addProject",{name:"local-build",path})).project.id;
  const call=(action,payload={})=>applyClient(action,{projectId,...payload},{kick(){}});
  await call("saveAutomation",{confirmed:true,automation:{level:4,repo:"Example/desk",base:"main",paused:false,paths:["ui/app.jsx"],files:["ui/app.jsx"],test:"test"}});
  const run=async()=>{
    await runWorker(projectId,id,{cloneFrom:path,test:async()=>({ok:true,log:"ok 1 - proof"}),deliver:()=>assert.fail("must not push")});
    const view=await call("snapshot"),f=view.project.governance.flows.find(i=>i.id===id),task=view.tasks.find(i=>i.id===id);
    return {v:f.v7,f,task,act:(decision,opts)=>call("workflowDecision",{decision,taskId:id,expectedAt:task.updatedAt,planRevision:f.v7.planRevision,...opts})};
  };
  await call("submitRequirement",{id,implement:true,title:"调整导航"});
  const failed=await run();
  assert.equal(failed.f.calls,0);
  assert.equal(failed.v.installedBuild,manifest.hash,failed.task.result);
  assert.equal(failed.v.resumable,true);
  await failed.act("resume",{installedBuild:manifest.hash});
  const plan=await run();
  assert.equal(plan.v.state,"confirm",plan.task.result);
  await plan.act("confirm");
  const result=await run();
  trial(result);
  assert.equal(result.v.localBuild,manifest.hash);
  assert.equal(result.f.delivery,"已验证");
  assert.equal(result.f.sha,undefined);
  assert.ok(!readFileSync(join(path,"ui/app.jsx"),"utf8").includes("/* isolated */"));
});

test("scope is confirmed before freezing, ordinary plans incur no extra model turn",async()=>{
  const {plan,run}=await start("scope");
  assert.deepEqual(plan.v.plan.edges.map(e=>e.source),["TL","Tester"]);
  assert.deepEqual(plan.v.operations.filter(o=>o.role).map(o=>o.name),["PLAN","SCOPE"]);
  await plan.decide("confirm");
  const result=await run();
  trial(result);
  assert.equal(result.v.suiteHistory[0].cases.length,1);
  assert.equal(result.v.tickets[0].precheck.passed,true);
  const other=await start("scope-ordinary");
  assert.equal(other.plan.f.calls,1);
});

test("failed preload cannot produce a frozen suite or developer request",async()=>{
  const {plan,run}=await start("invalid-fixture");
  await plan.decide("confirm");
  const result=await run({test:async()=>({ok:true}),precheck:async()=>({ok:false,log:"missing import"})});
  assert.equal(result.v.state,"paused");
  assert.equal(result.v.suiteHistory.length,0);
  assert.equal(result.v.operations.some(o=>o.name==="DEVELOP"),false);
  assert.match(result.task.result,/预检失败/);
});

const missed=()=>({ok:false,runs:[{id:"C1",pass:false,error:"Timed out locating disclosure"}],log:"not ok 1 - lookup"});
const proven=()=>({ok:true,runs:[{id:"C1",pass:true,probes:[{kind:"disclosure",before:2,after:1}]}],log:"ok 1 - disclosure"});
test("same-version proof seals the source, uses one V ticket and cannot be granted on passing alone",async()=>{
  for(const scenario of ["locator","unproven"]){
    const {plan,run}=await start(scenario); await plan.decide("confirm");
    let original;
    const r=await run({test:async(_cwd,_test,_signal,_image,suite)=>{
      if(!suite)return {ok:true};
      if(!original){original=suite.hash;return missed();}
      return scenario==="locator"?proven():{ok:true,log:"ok 1 - false green"};
    }});
    const v=r.v;
    assert.deepEqual(v.tickets.map(t=>t.id),["T1","V1"],r.task.result);
    assert.equal(v.tickets[0].outcome,"未验证");
    assert.equal(v.suiteHistory[0].hash,original);
    assert.equal(v.operations.filter(o=>o.name==="DEVELOP").length,1);
    assert.equal(v.operations.filter(o=>o.name==="FREEZE").length,1);
    assert.equal(v.operations.filter(o=>o.name==="VALIDITY").length,0);
    assert.equal(v.operations.filter(o=>o.name==="同版定位对照").length,1);
    if(scenario==="locator"){
      trial(r);assert.ok(v.validity.replay);assert.notEqual(v.validity.effectiveHash,original);
      assert.equal(v.tickets[0].tree,v.tickets[1].tree);
    }else{
      assert.equal(v.state,"paused");assert.equal(v.auditable,undefined);
      assert.equal(v.verified,undefined);assert.match(r.task.result,/运行证据/);
    }
  }
});

test("a paused candidate can be audited exactly once without reopening development",async()=>{
  const {plan,run,send}=await start("archive");await plan.decide("confirm");
  const prior=await run({test:async(_c,_t,_s,_i,suite)=>suite?{ok:false,log:"not ok 1 - original"}:{ok:true}});
  assert.equal(prior.v.auditable,true,prior.task.result);
  const action={...prior.base,decision:"audit",tree:prior.f.codeVersion,contract:prior.v.tickets.at(-1).contract};
  await assert.rejects(send("workflowDecision",{...action,tree:"stale"}));
  await send("workflowDecision",action);
  await assert.rejects(send("workflowDecision",action));
  let count=0;
  const after=await run({test:async()=>++count===1?missed():proven()});
  trial(after);
  assert.equal(after.v.audit.tokens,prior.f.tokens);
  assert.equal(after.v.tickets[0].checks.length,prior.v.tickets[0].checks.length);
  assert.equal(after.f.codeVersion,prior.f.codeVersion);
  assert.deepEqual(after.v.operations.slice(prior.v.operations.length).filter(o=>o.role).map(o=>o.name),["TEST","REVIEW","SIGN"]);
});

test("ambiguous errors get one read-only decision without a new developer cycle",async()=>{
  const {plan,run}=await start("uncertain"); await plan.decide("confirm");
  const result=await run({test:async(_c,_t,_s,_i,suite)=>suite?missed():{ok:true}});
  assert.equal(result.v.state,"paused");
  assert.equal(result.v.validity.review,"unknown",result.task.result);
  assert.equal(result.v.operations.filter(o=>o.name==="VALIDITY").length,1);
  assert.equal(result.v.operations.filter(o=>o.name==="DEVELOP").length,1);
  assert.equal(result.v.auditable,undefined);
});
