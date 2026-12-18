// A single lease and usage ledger span all tickets. Never call the legacy repair loop.
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { check, clip, digest, iso, listing, parseJSON, projectId, sensitive, valid, within } from "./util.mjs";
import { sourceBank } from "./materials.mjs";
import { assertBuild, installBaseline } from "./local-base.mjs";
import { tx } from "./db.mjs";
import { delegate, problem, routesFor } from "./llm.mjs";
import { boundaries, decide, finding, freeze, parsePlan, preferences, sessionFor, verdict } from "./contracts.mjs";
import { applyAdapters, classifyFailure, effectiveSuite, frozenSuite, locatorRisk, witness } from "./validity.mjs";
import { git, isOrigin, resolveImage, runsDir, verifyWorkspace, writeChanges, ChangeRejected, testInDocker, deliver, patchLimit } from "./workspace.mjs";
import { validateCompletion } from "./flow.mjs";
import * as queue from "./queue.mjs";
import { preparePreview, deliveryKey } from "./preview.mjs";

const PLAN = 'Ask one consolidated {"question":"..."} for unresolved decisions or return {"goal":"...","lowRisk":false,' +
  '"must":["observable behavior"],"should":[],"optional":[],"excluded":[],"checklist":["task"],"parts":[]}. Prefer one ticket (parts=[]). ' +
  'Split only separate deliveries, dependencies or actual parallel work. Each part {"title":"...","reason":"delivery|dependency|parallel",' +
  '"needs":[earlier 1-based part numbers],"items":[1-based checklist numbers]}. Cover each item exactly once. Cross-platform, shared-state, ' +
  'migration and high-impact work cannot be lowRisk. Consider meaningful boundary cases NOW. Include "edges":[{"must":1,"behavior":"proposed user-facing decision"}] (0–5) only where the user must confirm a functional tradeoff. Avoid speculative exceptions.';
const SCOPE = 'Before user confirmation, check the draft once for missing high-impact user-visible boundaries. Return {"edges":[]} unless material behavior is undecided. At most 3 extra {"must":1,"behavior":"proposed outcome for the user to confirm"} entries. No code, tests, new features, duplicates, requests or hypothetical combinations. Under 300 tokens.';
const FREEZE = 'Independent tester before editing. Return {"cases":[{"part":1,"must":1,"platform":"one target","input":"...",' +
  '"expected":"...","code":"complete Node ESM test"}]}. ' +
  'Each code runs in a separate file at repository root after npm test. Use node:test and node:assert/strict. ' +
  'Test behavior, no network, no changes to source, no skipping. Do not invent product criteria. Use only confirmed Must, attached boundaries and named platforms. No optional tests or extra corner cases, fuzzing, stress tests, exhaustive combinations, arbitrary sleeps or speculative failures. Use minimal representative inputs. ' +
  'For common imports/helpers, put ONE string (max 6000 characters) in top-level "prelude", prepended verbatim to each code string. Use compact tests (combined expanded limit 96000 characters). ' +
  'Each case must include a runnable test with assert calls. Prefer concise observable behavior tests over implementation details.';
const IMPLEMENT = 'Implement only the current checklist. Return {"edits":[{"path":"...","old":"unique exact text","new":"..."}],' +
  '"files":[{"path":"new path","content":"..."}],"note":"concise implementation checkpoint"}. Do not modify tests, build entrypoints or configuration. ' +
  'Do not change accepted behavior outside scope. Self-check failures require a specific new correction. Do not issue a verdict. ' +
  'Use short unique literal anchors copied without line markers; never replace entire large blocks for tiny changes. Keep existing test selectors and interactions working.';
const JUDGE = 'Read-only judgment within the frozen scope. JSON {"version":"exact candidate id","pass":true,"evidence":"observations",' +
  '"findings":[{"must":0,"platform":"one target","action":"repro","actual":"observed","level":"P0|P1|P2|P3|idea","evidence":"concrete proof"}]}. ' +
  'Use 1-based must for a violation, 0 otherwise. P0 irreversible, P1 core broken, P2 limited, P3 cosmetic. New suggestions use idea. ' +
  'A failure requires concrete evidence. Do not infer unobserved results or demand unpromised behavior. Judge only the confirmed Must, boundaries and target. Out-of-scope scenarios must use must 0 and level idea. Do not propose new tests. For locatorEvidence, both versions use the same behavior assertions. Only a failed helper lookup changed, with independent full replay. Treat workspace bridge tests as JS behavior, never claim native OS testing.';
const RISK = 'Independent planner. Assess optional deviations together. JSON {"rulings":[{"key":"issue key","status":"fix|accept|defer",' +
  '"limited":true,"reversible":true,"nonCore":true,"workaround":"alternative or empty","costExceedsBenefit":false,"reason":"specific rationale"}]}. ' +
  'If cumulative impact harms a core flow choose fix. Unknown frequency is not low probability.';
const protectedFile = p => /(^|\/)(__tests__|tests?|specs?|scripts?|fixtures?|mac\/build\.sh|mac\/deploy\.sh)(\/|$)|\.(?:spec|test)\.|(^|\/)(build|vite\.config|webpack\.config)\./i.test(p);
const evidence = r => clip([r.cases, r.lifecycle, r.summary, r.partial, r.log].filter(Boolean).join("\n"), 9500);
function reportIssue(v, issue, decision, source) {
  const old = v.issues.find(i => i.key === issue.key);
  if (old) {
    old.observations.push({ source, evidence: issue.evidence, level: issue.level, decision });
    const rank = ["idea", "P3", "P2", "P1", "P0"];
    if (rank.indexOf(issue.level) > rank.indexOf(old.level) || decision.status === "fix" && old.status !== "fix") {
      Object.assign(old, issue, decision);
      delete old.resolvedBy;
      delete old.verifiedAt;
    }
    return old;
  }
  const record = { ...issue, ...decision, id: "I" + (v.issues.length + 1), observations: [{ source, evidence: issue.evidence }] };
  v.issues.push(record);
  return record;
}

export async function runFeature(job, signal, flow, deps = {}) {
  const policy = queue.permission(job), level = flow.data().v7.localBuild ? Math.min(3, policy.level) : policy.level, dev = flow.data().size === "refactor" ? "refactor" : "fullstack";
  const current = () => flow.data().v7;
  const guard = () => {
    signal.throwIfAborted();
    flow.check();
    check(projectId(job.path) === job.projectId, "项目目录已改变");
    queue.permission(job);
    const live = tx(db => preferences(db, job.projectId), "READ");
    check(deliveryKey(live) === deliveryKey(current().settings), "验收环境授权已改变，旧流程已停止");
  };
  const advance = (phase, name, fn) => {
    guard();
    return flow.advance(phase, name, fn);
  };
  const progress = msg => queue.progress(job, msg);
  const stop = reason => queue.finish(job, "blocked", reason);
  const step = (phase, name, fn) => {
    const f = advance(phase, name, fn);
    progress(name);
    return f;
  };
  const effect = async (name, run, record) => {
    const id = randomUUID();
    advance(null, name, v => {
      check(!v.pending, "上次操作尚未核对");
      v.pending = { name, id, at: iso() };
    });
    let value;
    try { value = await run(); } catch (error) {
      // ChangeRejected is raised only by the preflight, before any write.
      if (error instanceof ChangeRejected) advance(null,null,v=>{
        check(v.pending?.id === id,"操作已过期");
        Object.assign(v.operations.at(-1),{id,finished:iso(),result:"preflight-rejected"});
        delete v.pending;
      });
      throw error;
    }
    advance(null, null, (v, f) => {
      check(v.pending?.id === id, "操作已过期");
      Object.assign(v.operations.at(-1), { id, finished: iso() });
      delete v.pending;
      record?.(value, v, f);
    });
    return value;
  };
  const ask = async (role, purpose, prompt, context, pinned, materials) => {
    check(pinned?.provider && pinned.model, "请先在模型管理配置 " + role);
    const bounded=purpose==="VALIDITY" || purpose==="SCOPE";
    for (;;) {
      const f = advance(null, purpose, v => {
        Object.assign(v.operations.at(-1), { role, materials, provider: pinned.provider, model: pinned.model, effort: pinned.effort,
          account: pinned.account ?? "default", ticket: v.tickets.at(-1)?.id });
      });
      check(["TEST", "REVIEW", "SIGN", "RISK"].includes(purpose) || f.calls + 3 < f.config.maxCalls,
        "剩余调用不足以完成独立验证，已保留收尾额度");
      const result = await delegate(job.path, { role, title: job.title, timeout: bounded?60000:600000, expectedProvider: pinned.provider,
        expectedAccount: pinned.account ?? "default", expectedRoute: pinned, context,
        task: "DESK_V7_" + purpose + " JSON only. Chinese explanations. " + prompt }, signal,
        { id: job.id, feature: job.id, job, pinned, bounded, record: event => queue.recordStage(job, event) });
      if (result.error === "budget") check(false, result.reason);
      advance(null, null, v => Object.assign(v.operations.at(-1), { usage: result.usage, result: result.error || "returned" }));
      if (!bounded && ["busy", "transient"].includes(result.error) && (current().retries ?? 0) < f.config.maxApiRetries) {
        advance(null, "服务退避", v => v.retries = (v.retries ?? 0) + 1);
        await new Promise(resolve => setTimeout(resolve, Math.min(5000, 250 * 2 ** current().retries)));
        continue;
      }
      check(!result.error && !result.telemetryError && !result.truncated && valid(result.answer, 120000),
        problem({ code: result.error }, "模型输出不完整或记录失败，已停止"));
      const obj = parseJSON(result.answer);
      check(obj && typeof obj === "object" && !Array.isArray(obj), "模型返回格式无效");
      return obj;
    }
  };

  let cwd = flow.data().workspace;
  const repo = (...args) => git(cwd, signal, ...args);
  const line = async (...args) => (await repo(...args)).trim();
  const diff = () => repo("diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", current().base, "--");
  const initial = current();
  const request = { title: job.title, description: job.description, feedback: initial.confirmations.slice(-3) };
  if (!cwd) {
    check((initial.state === "planning" || (initial.state === "execute" && initial.localBuild && initial.confirmedAt)) &&
      (await git(job.path, signal, "rev-parse", "--show-toplevel")).trim() === job.path,
      "请选择 Git 仓库根目录");
    const source = level >= 4 ? (await git(job.path, signal, "remote", "get-url", "origin")).trim() : job.path;
    check(level < 4 || isOrigin(source, policy.repo), "授权的远程仓库与项目不一致");
    await effect("准备只读基线", async () => {
      await mkdir(runsDir(), { recursive: true, mode: 0o700 });
      cwd = await realpath(await mkdtemp(join(runsDir(), "feature-")));
      await git(runsDir(), signal, "clone", "--no-local", "--single-branch", ...(level >= 4 ? ["--branch", policy.base] : []), "--", deps.cloneFrom ?? source, cwd);
      if (initial.localBuild) await installBaseline(job.path, cwd, initial.localBuild, signal);
      return { base: await line("rev-parse", "HEAD"), tree: await line("write-tree") };
    }, ({ base, tree }, v, f) => {
      Object.assign(v, { base, revision: job.revision, baseline: tree });
      Object.assign(f, { workspace: cwd, requiredGates: ["implementation", ...(level >= 3 ? ["npm:" + policy.test] : []), "tester", "review", "tl"] });
    });
  } else {
    check(dirname(cwd) === await realpath(runsDir()) && /\/feature-\w+$/.test(cwd) && await realpath(cwd) === cwd, "工作区身份异常");
    check((await line("rev-parse", "HEAD")) === (flow.data().sha || initial.base), "基线已变化");
    verifyWorkspace({ workspace: cwd, codeVersion: flow.data().codeVersion || initial.baseline }, signal);
    if (!initial.confirmedAt && !initial.localBuild && level < 4) check((await git(job.path, signal, "rev-parse", "HEAD")).trim() === initial.base,
      "确认前源代码已更新，请基于新版本重新规划");
  }

  if (!flow.data().codeVersion) {
    const build = assertBuild(job.path, cwd);
    if (build) advance(null,null,v => v.baselineBuild = build);
  }
  const index = new Map();
  for (const record of (await repo("ls-files", "--stage", "-z")).split("\0")) {
    const match = /^(100644|100755) ([a-f0-9]{40,64}) 0\t(.+)$/.exec(record);
    if (match && within(match[3], policy.paths)) index.set(match[3],match[2]);
  }
  const selected = new Set(policy.files);
  const bank=sourceBank({cwd,index,paths:policy.paths,guard,question:job.title+"\n"+job.description,
    prior:initial.sourceIndex,persist:sourceIndex=>advance(null,null,v=>v.sourceIndex=sourceIndex)});
  async function withIndex(role, stage, prompt, input, route) {
    const stageState = current();
    const session = await bank.stage(stage, [...selected], Math.min(60000, Math.floor(flow.config.requestTokens * .6)),
      stageState.extraStage === stage ? stageState.extra : []);
    let added;
    for(let round=0;round<=2;round++) {
      const {shown,receipt}=await session.snapshot();
      const instruction = ' The supplied excerpts are cumulative for this stage. Use existing evidence first. ' +
        (receipt.partial?'Only the most relevant portions of the requested ranges fit the budget. Use the visible line markers. ':'') +
        (round<2 && !receipt.partial?'Only for a specific missing interface, request short ranges as {"need":["path:10-42"],"symbol":"name"}. Target under 100 lines. Never fill every gap in a file. Up to 10 indexed files, 64 spans, 2 supplements. Do not request already supplied lines.' :
          'This is the final material budget. Give the deliverable or report {"blocked":"specific missing evidence"}.') +
        ' Never invent APIs. If unable to proceed, report {"blocked":"concrete gap"}. Line markers are not source.';
      const reply = await ask(role,stage,prompt+instruction,
        {...input,index:listing([...index.keys()].map(path=>({path})),6000),sources:shown},route,{...receipt,round,added});
      if (reply.blocked) check(false,"材料缺口 · "+clip(String(reply.blocked),280));
      if (!reply.need?.length) return { reply, shown, receipt:{...receipt,round}, operation:current().operations.at(-1).number };
      const hint=typeof reply.symbol==="string"?clip(reply.symbol,180):"";
      advance(null,null,v=>v.operations.at(-1).requested={
        files:Array.isArray(reply.need)?reply.need.slice(0,64).map(path=>clip(String(path),280)):[],symbol:hint});
      check(round<2 && !receipt.partial,receipt.partial?"源码预算用尽，已保留最后请求":"补料达到两次上限，已保留最后请求");
      added = await session.supplement(reply.need,hint);
      advance(null,null,v=>v.operations.at(-1).newLines=added);
      for(const request of reply.need) selected.add(request.split(":")[0]);
    }
  }
  function resolveRoutes() {
    const routes = routesFor(job.path);
    for (const role of ["tl", dev, "tester", "review", ...(initial.design ? ["ux"] : [])])
      check(routes[role]?.provider, "请先在模型管理配置 " + role);
    return routes;
  }
  if (initial.state === "planning") {
    const routes = resolveRoutes();
    const { target } = initial.settings;
    check(target === "workspace" || level >= 3, "请先在 L3 或更高等级授权构建验收版本");
    check(!["mac", "both"].includes(target) || process.platform === "darwin", "需要有本机授权的 macOS 宿主");
    advance(null, "核对运行环境");
    await resolveImage({ cwd, policy, job, signal, progress, deps });
    const merge = initial.settings.merged && dev === "fullstack" && !initial.design && initial.settings.target !== "both" &&
      ["bug", "ui", "feature"].includes(flow.data().size);
    const planner = merge ? routes.combined ?? routes.tl : routes.tl;
    step("ANALYSIS", "Planner 正在确认范围与验收条件");
    const { reply } = await withIndex("tl", "PLAN", PLAN, { request, targets: initial.settings.target, authorizedPaths: policy.paths }, planner);
    const plan = parsePlan(reply, initial.settings);
    if(!plan.question && (!plan.lowRisk || plan.edges.length || flow.data().size==="complex")) {
      const {edges}=await ask("tester","SCOPE",SCOPE,{goal:clip(plan.goal,450),must:plan.must.map(x=>clip(x,100)),
        known:plan.edges,platforms:plan.platforms},routes.tester);
      for(const e of boundaries(edges,plan.must,"Tester")) {
        if(!plan.edges.some(x=>x.must===e.must && x.behavior===e.behavior))plan.edges.push(e);
      }
    }
    advance(null, null, v => {
      Object.assign(v, { plan, planRevision: v.planRevision + 1, state: plan.question ? "question" : "confirm",
        merged: !!(merge && plan.lowRisk), planningRoute: planner, selected: [...selected] });
      if (v.merged) {
        const s = sessionFor(v, planner);
        s.notes.push(plan.goal);
        s.characters += plan.goal.length;
      }
    });
    return stop(plan.question || "请确认方案后开始开发。确认前不会改动代码。");
  }

  const { plan, settings } = initial;
  check(initial.confirmedAt && plan?.must?.length && initial.planHash === digest(JSON.stringify(plan)) &&
    initial.revision === job.revision, "方案未确认、已改变或授权已失效");
  for (const file of initial.selected ?? []) if (index.has(file)) selected.add(file);
  const { image } = await resolveImage({ cwd, policy, job, signal, progress, deps });
  const runTests = async (suite,mode="full") => {
    advance(null, mode==="precheck"?"冻结前检查测试":mode==="contrast"?"同版定位对照":suite ? "执行冻结测试" : "检查原始基线");
    if(mode==="precheck" && deps.test) return deps.precheck ? deps.precheck(suite) : {ok:true};
    if (deps.test) return deps.test(cwd, policy.test, signal, image, suite);
    if (!suite) return testInDocker(cwd, policy.test, signal, image);
    const path = await realpath(await mkdtemp(join(runsDir(), "checks-")));
    try {
      await Promise.all(suite.cases.map(c => writeFile(join(path, c.id + ".mjs"), c.code, { flag: "wx" })));
      return await testInDocker(cwd, policy.test, signal, image, undefined, { path, count: suite.cases.length, ids:suite.cases.map(c=>c.id),
        mode:mode==="contrast" && initial.baselineBuild?"probe-build":mode });
    } finally { await rm(path, { recursive: true, force: true }); }
  };

  function ticket(type, part, work = [], proofTitle) {
    const v = current(), resumed = type === "T" && v.restarts?.at(-1)?.previous === v.tickets.at(-1)?.id && v.tickets.length;
    const routes = resumed || type==="V" ? v.routes : resolveRoutes();
    const id = type + (v.tickets.filter(t => t.type === type).length + 1);
    const developer = resumed ? routes[dev] : v.merged ? (!v.tickets.length ? v.planningRoute : routes.combined ?? routes.tl) : routes[dev];
    const title = type === "T" ? plan.parts[part - 1].title : type === "V" ? proofTitle || "补充缺失证据" : "修复 " + work.map(i => i.id).join("、");
    return step(type === "V" ? "TESTING" : "LOCKED", id + " · " + title, (v, f) => {
      if (type !== "T") check(v.tickets.filter(t => t.type !== "T").length < f.config.maxRepairs, "整单后续派工额度已耗尽");
      const t = { id, type, part, title, origin: v.tickets.at(-1)?.id, issues: work.map(i => i.id), at: iso(), checks: [] };
      if (type !== "V") {
        t.session = sessionFor(v, developer).id;
        t.model = developer.model;
        if (type === "B") {
          f.repairs++;
          f.activeBug = "T" + part;
          check(v.tickets.filter(i => i.type === "B" && i.part === part).length < f.config.maxBugFixes, "来源工单的修复额度已耗尽");
        } else f.activeBug = null;
      }
      if (resumed) t.resumes = v.tickets.at(-1).id;
      v.part = part;
      v.routes = { ...routes, [dev]: developer };
      v.tickets.push(t);
    }).v7;
  }
  const seal = (outcome, extra = {}) => advance(null, null, v => {
    const t = v.tickets.at(-1);
    check(!t.outcome, "禁止覆盖已封存的工单");
    Object.assign(t, { outcome, ended: iso(), ...extra });
  });
  async function assess(findings, source) {
    const soft = findings.filter(i => ["P2", "P3"].includes(i.level));
    const rulings = soft.length ? (await ask("tl", "RISK", RISK, { policy: settings.risk, plan, issues: soft }, resolveRoutes().tl)).rulings : [];
    check(Array.isArray(rulings), "风险裁定不完整");
    const work = [];
    advance("TRIAGE", "逐项汇总发现", (v, f) => {
      for (const item of findings) {
        const decision = decide(item, rulings.find(r => r?.key === item.key), settings.risk);
        const issue = reportIssue(v, item, decision, source);
        if (issue.status === "backlog") {
          if (!f.backlog.some(b => b.id === issue.id)) f.backlog.push({ id: issue.id, title: issue.action, reason: issue.actual, status: "待规划" });
        } else {
          f.backlog = f.backlog.filter(b => b.id !== issue.id);
          if (issue.status === "fix") {
            if (!work.some(i => i.key === issue.key)) work.push(issue);
          } else if (item.level === issue.level && issue.status !== "verified") Object.assign(issue, decision);
        }
      }
    });
    return work;
  }

  // A source ticket can only move forward. Even a model verdict cannot
  // override a failed assertion or grant a verification gate.
  async function inspectFailure(tree,patch,suite,result,archived=false) {
    const state=current(), source=state.tickets.at(-1);
    const decision=classifyFailure(result,suite,plan,!!state.baselineBuild);
    if(decision.kind==="product" && !archived)return null;
    check(!state.validity,"已核查过本来源链，禁止重复核查");
    if(!archived)seal("未验证",{tree});
    const key=digest(JSON.stringify([state.planHash,source.id,tree,suite.hash,image]));
    step("TESTING","核查测试有效性",v=>{
      check(!v.validity && !v.seen.includes(key),"核查已处理");
      v.seen.push(key);
      v.validity={key,tree,originalHash:suite.hash,planHash:v.planHash,source:source.id,at:iso(),
        outcome:"unverified",kind:decision.kind,reason:decision.reason,
        failures:result.runs?.filter(r=>!r.pass).map(r=>({id:r.id,error:clip(r.error,300)}))??[]};
    });
    if(decision.kind==="uncertain") {
      const failures=result.runs.filter(r=>!r.pass);
      check(failures.length<=4,"核查材料过多，已保留失败证据");
      const batch=failures.map(r=>{
        const c=suite.cases.find(k=>k.id===r.id);
        return {id:r.id,must:plan.must[c.must-1],input:clip(c.input,150),expected:clip(c.expected,150),
          failure:clip(r.error,300),test:clip(c.code.slice(-450),450)};
      });
      const judgement=await ask("review","VALIDITY",
        'Read-only. Classify the batched failures ONCE. No edits, no source requests, no additional tests. JSON {"kind":"product|test|unknown","id":"case id","reason":"concrete evidence under 180 characters"}. Only mark product if the intended target and observable violation are proven. Missing evidence means unknown. Under 300 tokens.',
        {batch,change:clip(patch,900)},state.routes.review);
      const c=suite.cases.find(k=>k.id===judgement.id && failures.some(r=>r.id===k.id));
      check(["product","test","unknown"].includes(judgement.kind) && valid(judgement.reason,180) && c && !judgement.need,
        "独立核查缺少有效证据");
      advance(null,null,v=>Object.assign(v.validity,{review:judgement.kind,reason:judgement.reason,ended:iso()}));
      if(judgement.kind==="product" && !archived && failures.length===1 && c.must){
        const issue=finding({must:c.must,platform:c.platform,action:clip(c.input,190),actual:judgement.reason,
          evidence:clip(failures[0].error,600),level:"P1"},plan);
        return {work:await assess([issue],source.id)};
      }
      check(false,"核查未放行，继续保留冻结用例。"+judgement.reason);
    }
    check(decision.kind==="contrast",decision.reason || "原失败不能归因于测试定位，不再自动派工");
    const changes=decision.changes, alternate=applyAdapters(suite,plan,changes);
    const ids=changes.map(x=>x.id);
    const proof=ticket("V",state.part,[],"核对测试定位与原断言").tickets.at(-1);
    advance(null,null,v=>{
      Object.assign(v.validity,{proof:proof.id,changes});
      Object.assign(v.tickets.at(-1),{tree,contract:suite.hash,missing:ids});
    });
    verifyWorkspace(flow.data(),signal);
    const control=await runTests({cases:alternate.cases.filter(c=>ids.includes(c.id))},"contrast");
    verifyWorkspace(flow.data(),signal);
    advance(null,null,v=>v.tickets.at(-1).checks.push({tree,passed:control.ok,log:clip(evidence(control),1800)}));
    const observations=witness(control,changes);
    advance(null,null,v=>{
      Object.assign(v.validity,{observations,effectiveHash:alternate.hash,outcome:"confirmed",ended:iso()});
      v.tickets.at(-1).effectiveContract=alternate.hash;
    });
    return {tree,patch,suite:effectiveSuite(current(),tree),log:evidence(control)};
  }

  async function develop(v, work) {
    const { routes, part } = v, t = v.tickets.at(-1);
    const checklist = plan.parts[part - 1].items.map(i => plan.checklist[i - 1]);
    if (!v.suiteHistory.length || work.length) {
      step("LOCKED", "独立 Tester 正在冻结验收用例");
      const prompt = FREEZE + (work.length ?
        ' Only add regression cases for the supplied work. Include "issue":"I1" (exact issue id), matching must (possibly 0) and platform for each issue. Existing tests remain frozen.' :
        ' Cover each 1-based Must once per target, at least one test per part. Combine confirmed boundaries into their parent case, include "edges":[1-based indices from plan.edges for this Must].')+
        ' Return exactly '+(work.length||Math.max(plan.must.length*plan.platforms.length,plan.parts.length))+' cases.';
      const testContext = current().baselineBuild ? {
        runtime: "AgentDesk. Node 22, ESM test file at project root, dist/app.js already built. Use fresh jsdom with window.desk and real store actions or deterministic snapshots. Import ./test/setup.mjs first if using store, never create live model calls. Close windows. Test user-visible behavior, not exact internal DOM structure, regex over source, or future API names.",
        compatibility: "Use existing independent model management, PM chat and team pages. Preserve all previous accessible entries, including the team. Project creation, renaming and editing are observable through store responses. A new feature needs behavior assertions, no assumed new schema.",
        ...(index.has("test/setup.mjs") && index.has("src/store.mjs") && {
          harness: "Use import {project,mountDesk} from './test/setup.mjs' first. In test(name,async t=>{...}) call h=await mountDesk(t,{web:true or false}) for the same production bundle with either bridge mode. No native shell calls in a workspace target. Use h.disclosure(caption) for expandable groups, h.modelRows() for actual model editor buttons. Never guess model button text or match a group by prefix over projects. Check visible behavior and account for hidden elements. Existing regressions exercise board, model saving and user journeys. Do not require access to unrelated page implementations.",
          store: "Import {applyClient} from './src/store.mjs'. Call applyClient(action,payload,{kick(){},chat(){}}) for real isolated store with no dispatch. addProject {path:project(uniqueName),name} returns {projects,project,tasks}. snapshot {projectId} reads persisted state. updateProject {projectId,name}. submitRequirement {projectId,id:randomUUID(),title}. addTask {projectId,title,agentId:'tl'}. updateTask {projectId,taskId,status:'blocked',expectedAt:task.updatedAt}. Do not assume new fields. Test observed order or remount with a fresh bridge. Use a deterministic snapshot for legacy/empty projects."
        })
      } : undefined;
      const {goal,must,edges,excluded,platforms,parts}=plan;
      const { reply } = await withIndex("tester", "FREEZE", prompt, { plan:{goal,must,edges,excluded,platforms,parts}, work, testContext }, routes.tester);
      const suite = freeze(reply, plan, work.length ? { work, id: t.id, part } : undefined);
      const precheck=level>=3 ? await runTests(suite,"precheck") : null;
      const risks=suite.cases.filter(c=>locatorRisk(c).length).map(c=>c.id);
      advance(null,null,v=>v.tickets.at(-1).precheck={passed:precheck?.ok??null,risks,hash:suite.hash});
      check(!precheck || precheck.ok===true,"测试预检失败，未开始开发。"+clip(precheck?.log,300));
      advance(null, null, v => {
        v.suiteHistory.push({ ...suite, ticket: t.id });
        v.selected = [...selected];
      });
    }
    const suite = frozenSuite(current());
    check(suite.cases.length && suite.cases.length <= 96, "没有匹配的测试或测试范围已超限");
    step("DEVELOPING", t.id + " · 开发与自检", v => v.tickets.at(-1).contract = suite.hash);
    const seen = new Set(), tests = suite.cases, created = new Set(), before = await line("write-tree");
    let prefix = tests[0].code;
    for (const test of tests.slice(1)) {
      let i = 0;
      while (i < prefix.length && test.code[i] === prefix[i]) i++;
      prefix = prefix.slice(0, i);
    }
    prefix = tests.length > 1 ? prefix.slice(0, prefix.lastIndexOf("\n") + 1) : "";
    let feedback, lastCount, correction, rejected = 0;
    for (;;) {
      const session = current().sessions.at(-1);
      const context = {
        plan, checklist, design: v.designNotes, work, ticket: t.id, session: session.id, previous: session.notes,
        sharedTestPrelude: prefix, frozen: tests.map(c => ({...c,code:c.code.slice(prefix.length)})),
        selfCheck: feedback, allowed: policy.paths,
        ...(current().baselineBuild && {compatibility:"Preserve all existing pages, including independent model management and the team. Current tests and Chromium use button labels and existing selectors, including .project.selected and hidden navigation items queried directly. Preserve accessibility and existing controls. Only change authorized files. The SQLite store uses a writable db inside execute, use compatible initialization and migrations."})
      };
      // A rejected patch has not changed the tree. Keep the exact packet and
      // failing test evidence in memory. Never reopen the retrieval loop here.
      let resultPacket;
      if (correction) {
        const { shown, receipt, operation, proposed, reason }=correction;
        const prompt=IMPLEMENT+" No changes were written. Correct only the rejected patch against the same excerpts, addressing the original self-check. Return the complete corrected patch. No further source requests.";
        const corrected=await ask(dev,"DEVELOP",prompt,
          {...context,sources:shown,preflightError:reason,rejectedPatch:proposed},routes[dev],{...receipt,retryOf:operation});
        check(!corrected.need?.length && !corrected.blocked,"补丁纠正仍缺少依据，已停止重复补料");
        resultPacket={reply:corrected,shown,receipt,operation};
        correction=undefined;
      } else {
        resultPacket=await withIndex(dev,"DEVELOP",IMPLEMENT,context,routes[dev]);
      }
      const {reply,shown}=resultPacket;
      const proposed = [...(reply.edits ?? []), ...(reply.files ?? [])];
      check(proposed.length && proposed.every(e => typeof e?.path === "string" && !protectedFile(e.path)), "禁止修改测试、构建入口或提交空变更");
      const old = await line("write-tree");
      const tree = await effect("写入隔离副本", async () => {
        const paths = await writeChanges(cwd, policy.paths, shown.map(s => s.path), proposed, created,
          new Set(shown.filter(s => s.excerpt).map(s => s.path)));
        for (const path of paths) selected.add(path);
        await repo("add", "--", ...paths);
        for (const path of paths) bank.invalidate(path,await line("rev-parse",":"+path));
        return line("write-tree");
      }, (tree, state, f) => {
        f.codeVersion = tree;
        state.selected = [...selected];
        const s = state.sessions.at(-1);
        s.characters += JSON.stringify(reply).length;
        s.notes = [...s.notes, { ticket: t.id, tree, files: [...created], note: clip(String(reply.note || ""), 800) }].slice(-4);
      }).catch(error=>{
        if (!(error instanceof ChangeRejected)) throw error;
        verifyWorkspace({workspace:cwd,codeVersion:old},signal);
        const reason = clip(error.message,1200);
        const encoded=JSON.stringify(proposed);
        check(!sensitive.test(reason) && !sensitive.test(encoded) && encoded.length<=30000 &&
          rejected++ < 1, "补丁未通过写入前检查，已停止重复提交");
        correction={shown,receipt:resultPacket.receipt,operation:resultPacket.operation,proposed,reason};
        return null;
      });
      if (!tree) continue;
      check(tree !== old && tree !== before && !seen.has(tree), "补丁未改变结果或版本往返，停止自检");
      seen.add(tree);
      const patch = await diff();
      check(patch.trim() && patch.length <= patchLimit && !sensitive.test(patch), "差异为空、过大或包含敏感信息");
      verifyWorkspace(flow.data(), signal);
      const result = level >= 3 ? await runTests(suite) : { ok: null, log: "L2 没有测试执行授权" };
      const log = evidence(result);
      check(log && (typeof result.ok === "boolean" || level === 2), "自检缺少可核对证据");
      advance(null, null, v => v.tickets.at(-1).checks.push({ tree, passed: result.ok, log: clip(log, 1800) }));
      if (result.ok !== false) return { tree, patch, suite, log };
      const inspected=await inspectFailure(tree,patch,suite,result);
      if(inspected)return inspected;
      const failures = result.runs?.length ? result.runs.filter(r=>!r.pass).map(r=>r.id).sort() :
        log.split("\n").filter(l => /^not ok |^✗ /.test(l));
      const key = digest(result.runs?.length ? JSON.stringify(failures) : (failures.join("\n") || log).replace(/\d+/g, "#"));
      check(!seen.has(key) && (lastCount === undefined || (failures.length && failures.length < lastCount)),
        "同一失败复发或缺少实质进展，已停止自检");
      seen.add(key);
      lastCount = failures.length;
      feedback = log;
    }
  }

  async function validate({ tree, patch, suite, log }) {
    const version = digest(JSON.stringify([tree, image, policy.test, deliveryKey(settings), suite.hash]));
    const fingerprint = digest(patch);
    const gate = (name, evidence) => advance(null, null, (_, f) => {
      check(f.codeVersion === tree && evidence, "证据对应的版本已失效");
      f.gates.push({ name, pass: true, evidence, codeVersion: tree, version });
    });
    step("TESTING", "封存代码，独立验证", (v, f) => {
      f.gates = [];
      f.diffHash = fingerprint;
      v.tickets.at(-1).version = version;
      v.tickets.at(-1).tree = tree;
    });
    gate("implementation", fingerprint);
    verifyWorkspace(flow.data(), signal);
    if (level >= 3) {
      const measured = await runTests(suite);
      check(measured.ok === true && evidence(measured), "同一版本自检与独立测试结果冲突，已停止");
      const audit=current().validity;
      if(audit?.tree===tree && audit.effectiveHash){
        check(effectiveSuite(current(),tree).hash===suite.hash,"核查证据版本已变化");
        const observations=witness(measured,audit.changes);
        advance(null,null,v=>v.validity.replay={at:iso(),observations});
      }
      log = evidence(measured);
      gate("npm:" + policy.test, log);
    }
    const summaries = suite.cases.map(({ code, ...c }) => c);
    const materials = { plan, throughPart: current().part, version, cases: summaries, evidence: log, diff: patch,
      locatorEvidence:current().validity?.tree===tree?current().validity.observations:undefined };
    for (const role of ["tester", "review", "tl"]) {
      let cases = summaries;
      const proofs = [];
      if (role !== "tester") step(role === "review" ? "REVIEW" : "VALIDATING", role === "review" ? "独立审查" : "TL 只读核验");
      for (;;) {
        const prompt = JUDGE + ' Only judge parts up to throughPart. ' + (role === "tester" ?
          'Include "results":[{"id":"case id","pass":true,"evidence":"specific measured evidence"}] for every supplied case.' : "");
        const route = role === "tester" ? current().routes.tester : resolveRoutes()[role];
        const reply = await ask(role, { tester: "TEST", review: "REVIEW", tl: "SIGN" }[role], prompt,
          role === "tl" ? { plan, version, throughPart: current().part, gates: flow.data().gates } : { ...materials, cases }, route);
        const result = verdict(reply, version, { cases }, plan, role);
        advance(null, null, v => {
          const t = v.tickets.at(-1);
          (t.verdicts ??= []).push({ role, version, ...result });
        });
        const work = result.findings.length ? await assess(result.findings, current().tickets.at(-1).id) : [];
        if (work.length) {
          seal("未通过");
          check(initial.state!=="audit","原候选核查发现产品缺陷，已登记，未改动原版本");
          return work;
        }
        if (result.missing) {
          seal("未验证");
          check(!current().validity?.proof,"同版核查已有补证票，未取得完整独立证据");
          const measured = new Set(result.results.map(r => r.id));
          cases = cases.filter(c => !measured.has(c.id));
          proofs.push(...result.results.map(r => r.id + " " + r.evidence));
          const key = "proof:" + version + ":" + role + ":" + cases.map(c => c.id).join(",");
          check(!current().seen.includes(key), "相同的验证缺口仍未解决，停止派工");
          advance(null, null, v => v.seen.push(key));
          ticket("V", current().part);
          advance(null, null, v => Object.assign(v.tickets.at(-1), { version, tree, contract: suite.hash, missing: cases.map(c => c.id) }));
          continue;
        }
        gate(role, clip([...proofs, result.evidence].join("\n"), 4500));
        break;
      }
    }
    check(flow.data().gates.every(g => g.version === version), "证明对应了多个候选");
    validateCompletion(flow.data(), flow.data().requiredGates, tree);
    verifyWorkspace(flow.data(), signal);
    seal("通过");
    advance(null, null, v => {
      for (const issue of v.issues.filter(i => i.status === "fix")) {
        issue.status = "verified";
        issue.resolvedBy = v.tickets.findLast(t => t.issues.includes(issue.id))?.id;
        issue.verifiedAt = version;
      }
      v.verified = version;
    });
    return [];
  }

  let part = initial.part || 1, work = [];
  if(initial.state==="audit"){
    const {tree,contract}=initial.audit,suite=frozenSuite(initial);
    check(level===3 && tree===flow.data().codeVersion && contract===suite.hash && initial.tickets.at(-1).outcome==="未验证" &&
      initial.tickets.at(-1).id===initial.audit.ticket && part===plan.parts.length,"封存票、版本或测试已改变");
    const patch=await diff();
    check(patch.trim() && patch.length<=patchLimit && !sensitive.test(patch),"候选差异不可核对");
    step("TESTING","同一候选复现原冻结失败");
    const precheck=await runTests(suite,"precheck");
    check(precheck.ok===true,"原用例的语法或加载预检未通过");
    const reproduction=await runTests(suite);
    verifyWorkspace(flow.data(),signal);
    check(reproduction.ok===false,"原失败未复现，不能判定为测试缺陷");
    const inspected=await inspectFailure(tree,patch,suite,reproduction,true);
    check(inspected?.suite,"未取得有效补证");
    await validate(inspected);
    part++;
  } else if (initial.state === "repair") {
    const r = await ask("tl", "FEEDBACK", 'Classify user refusal under the confirmed plan. Return one finding as ' +
      '{"must":1,"platform":"one target","action":"...","actual":"...","level":"P1","evidence":"..."}. Out of scope uses must 0 and level idea.',
      { plan, feedback: initial.feedback }, resolveRoutes().tl);
    const issue = finding(r, plan);
    work = await assess([issue], "用户拒收");
    if (!work.length || level === 5) {
      advance(null, null, v => v.state = "paused");
      return stop(level === 5 ? "预发布已执行，需要重新授权后才能继续" : "拒收已登记，范围或风险需要重新确认");
    }
  } else if (initial.state === "execute") {
    if (level >= 3) {
      const baseline = await runTests();
      check(baseline.ok === true, "原始基线未通过，未开始开发。" + clip(evidence(baseline), 400));
    }
    if (initial.design) {
      const notes = await ask("ux", "DESIGN", 'Provide only the requested design advice as {"notes":"..."} without changing scope.',
        { plan }, resolveRoutes().ux);
      check(valid(notes.notes, 3000), "缺少设计交付");
      advance(null, null, v => v.designNotes = notes.notes);
    }
  }

  while (initial.state !== "prepare" && part <= plan.parts.length) {
    if (work.length) {
      check(!work.some(i => current().seen.includes("fix:" + i.key)), "同一缺陷再次出现，原工单链停止");
      advance(null, null, v => v.seen.push(...work.map(i => "fix:" + i.key)));
    }
    const claimed = ticket(work.length ? "B" : "T", part, work);
    const result = await develop(claimed, work);
    if(result.work){work=result.work;continue;}
    if (level === 2) {
      step("REVIEW", "L2 静态检查");
      for (const role of ["tester", "review", "tl"]) {
        const answer = await ask(role, "REVIEW", 'Static review only, no tests have run. Return {"evidence":"..."}',
          { plan, patch: result.patch }, claimed.routes[role]);
        check(valid(answer.evidence, 1800), "缺少静态检查结论");
        advance(null, null, v => (v.tickets.at(-1).verdicts ??= []).push({ role, evidence: answer.evidence }));
      }
      seal("未验证");
      advance(null, null, v => v.state = "unverified");
      return stop("L2 仅完成隔离实现和静态核查，缺少独立运行证据。请在 L3 授权下重新提交。");
    }
    work = await validate(result);
    if (!work.length) part++;
  }

  const final = flow.data();
  check(final.v7.verified && final.v7.tickets.at(-1).outcome === "通过" &&
    final.v7.part === plan.parts.length && final.v7.issues.every(i => i.status !== "fix"), "仍有阻断项");
  validateCompletion(final, final.requiredGates, final.codeVersion);
  verifyWorkspace(final, signal);
  const id = final.v7.verified;
  check(id === digest(JSON.stringify([final.codeVersion, image, policy.test, deliveryKey(settings), effectiveSuite(final.v7,final.codeVersion).hash])),
    "构建环境已变更，请重新验证");
  step("DELIVERING", "集成通过，准备验收版本");
  let candidate;
  try {
    candidate = await effect("构建并检查本机版本", () => (deps.prepare ?? preparePreview)({
      id, cwd, image, settings, signal, guard, feature: job.id, project: job.projectId
    }));
  } catch (error) {
    if (error.safePreparation) {
      advance(null, null, v => {
        delete v.pending;
        v.state = "unverified";
      });
      return stop(problem(error, "无法准备验收环境"));
    }
    throw error;
  }
  check(candidate?.id === id, "验收产物不属于当前版本");
  verifyWorkspace(final, signal);
  let report = (initial.localBuild ? "本机构建快照，仅本地验收，未推送远端。\n" : "") + "隔离副本 " + cwd + "\n同版验证通过 " + id.slice(0, 12);
  if (level >= 4) {
    const branch = "agentdesk/" + randomUUID();
    report += "\n" + await effect("提交并执行已授权交付", async () => {
      await repo("switch", "-c", branch);
      await repo("-c", "user.name=AgentDesk", "-c", "user.email=agentdesk@localhost", "-c", "commit.gpgsign=false", "commit", "-m", "AgentDesk verified change");
      const sha = await line("rev-parse", "HEAD");
      check((await line("rev-parse", "HEAD^{tree}")) === final.codeVersion, "提交版本与验证版本不同");
      advance(null, null, (_, f) => Object.assign(f, { sha, branch }));
      return (deps.deliver ?? deliver)({ cwd, branch, policy, signal, guard, progress, sha });
    });
  }
  advance(null, null, (v, f) => {
    v.candidate = candidate;
    v.state = "trial";
    f.delivery = ["已验证", "已提交 PR", "已部署预发布"][level - 3];
    f.deliveryEvidence = report;
  });
  queue.finish(job, "review", report);
}
