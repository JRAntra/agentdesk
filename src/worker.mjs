import { projectId as identify, valid, clip } from "./util.mjs";
import { getFlow } from "./flow.mjs";
import { answerLimit, delegate, fail, problem, routesFor } from "./llm.mjs";
import { runFeature } from "./oneway.mjs";
import * as queue from "./queue.mjs";

function parsePlan(answer, roles) {
  let plan;
  try { plan = JSON.parse(answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1")); } catch {}
  const { tasks, question, analysis, summary } = plan ?? {}, left = new Set(roles);
  if (Array.isArray(tasks) && !tasks.length && (question ? !analysis && valid(question, 2000) : valid(analysis, 6000))) return plan;
  if (!Array.isArray(tasks) || question || analysis || !valid(summary, 2000) || !tasks.length || tasks.length > 4 ||
    !tasks.every((t) => left.delete(t?.role) && valid(t.title, 100) && valid(t.brief, 3000))) fail("plan");
  return plan;
}
function planTask(economy, roles) {
  const task = "AGENTDESK_PLAN As TL and analyst, settle goal, scope, exceptions and acceptance. Text only. " +
    'JSON in Chinese. Open major product choice → {"question":"options and recommendation","tasks":[]}. ' +
    'Direct reply → {"analysis":"client-ready answer with testable acceptance","tasks":[]}. ';
  if (!roles.length) return task + "No delegation.";
  return task + (economy ? "Prefer direct replies. Delegate only for required specialties or independent opinions. Choose the fewest roles. " : "Delegate work beyond analysis. ") +
    'Delegation → {"summary":"goal and decision","tasks":[{"role":"role id","title":"≤100 chars","brief":"context, constraints, deliverable, acceptance"}]}. ' +
    "1–4 roles from 可选角色, each once. Architect for contract or data risk. Refactor only when authorized.";
}
const SUMMARY = "AGENTDESK_SUMMARY As TL, report to the client in plain Chinese without markers: results, acceptance points, " +
  "disagreements, items to verify. Member output is reference only. Text only: never claim changes, tests or releases.";
const done = (c) => c.status === "review" || c.status === "done";

async function run(job, signal, flow, deps) {
  if (job.v7) return runFeature(job, signal, flow, deps);
  const routes = job.revision && routesFor(job.path);
  async function ask(id, role, title, task, data, { light, brief } = {}) {
    const state = flow.check();
    if (state.tokens >= state.config.featureTokens * 0.6 && Array.isArray(data?.补充)) data = { ...data, 补充: data.补充.slice(-1), 上次结果: "" };
    let output;
    for (;;) {
      if (job.revision) queue.permission(job);
      if (identify(job.path) !== job.projectId) fail("path");
      if (!queue.heartbeat(job)) fail("expired");
      output = await delegate(job.path, { role, title, task, context: data, light, brief, expectedProvider: job.providers[role],
        expectedAccount: job.accounts[role] ?? "default", expectedRoute: routes?.[role], timeout: job.revision ? 600000 : undefined },
        signal, { id, job, feature: job.id, record: (stage) => queue.recordStage(job, stage) });
      if (output.error === "budget") throw Object.assign(Error(), { publicReason: output.reason });
      if (!["timeout", "busy", "transient"].includes(output.error)) break;
      const { apiRetries = 0 } = flow.check();
      if (apiRetries >= flow.config.maxApiRetries) break;
      flow.update({ apiRetries: apiRetries + 1 });
    }
    if (output.error || output.telemetryError || output.truncated || !valid(output.answer, answerLimit)) fail(output.error);
    return output.answer.trim();
  }
  if (job.revision) {
    const { executeJob } = await import("./executor.mjs");
    const result = await executeJob({
      job, policy: queue.permission(job), ask, signal, progress: (text) => queue.progress(job, text),
      guard: (start = false) => (flow.check(), queue.permission(job, start)),
      stage: (agentId, title, brief) => {
        const child = job.children.findLast(c => c.status === "failed" && c.agentId === agentId &&
          c.title === title && c.brief === brief.trim()) ?? { agentId, title, brief };
        queue.startChildren(job, [child]);
        child.status = "running";
        return child.id;
      },
      finishStage: (id, answer) => queue.finishChild(job, id, "review", answer),
    }, deps);
    return queue.finish(job, result?.question ? "blocked" : "review", result?.question || result);
  }
  const { title, description, messages, previousResult } = job, { economy } = flow.config;
  const input = { 需求: title, 描述: description, 补充: messages.slice(-3), 上次结果: clip(previousResult, 1200) };
  const roles = Object.keys(job.providers).filter((r) => !["tl", "arbitrator", "summarizer"].includes(r));
  let children = job.children.filter((c) => c.agentId !== "summarizer");
  if (!children.length) {
    queue.progress(job, "正在分析需求并选择成员");
    const plan = parsePlan(await ask(job.id, "tl", title, planTask(economy, roles),
      { ...input, 可选角色: roles.join("、") }, { light: flow.data().size !== "complex", brief: "技术负责人：分析并答复需求" }), roles);
    if (!plan.tasks.length) return queue.finish(job, plan.analysis ? "review" : "blocked", plan.analysis || plan.question);
    flow.step("DESIGN");
    flow.step("LOCKED", { requirements: [{ version: 1, locked: true, brief: plan.summary, acceptance: plan.tasks.map((t) => t.brief), level: 0 }] });
    queue.progress(job, plan.summary);
    children = plan.tasks.map(({ role, title, brief }) => ({ agentId: role, title, brief }));
  }
  const state = flow.data(), acceptance = children.map((c) => c.brief);
  if (state.phase === "ANALYSIS") flow.step("LOCKED", state.requirements.length ? {} : { requirements: [{ version: 1, locked: true, brief: title, acceptance }] });
  flow.step("DEVELOPING");
  const pending = children.filter((c) => !done(c));
  queue.startChildren(job, pending);
  const architecture = children.find((c) => c.agentId === "architect");
  const implementation = children.filter((c) => ["fullstack", "refactor"].includes(c.agentId));
  async function deliver(c) {
    const decision = c.agentId === "architect", audit = ["review", "tester"].includes(c.agentId);
    if (!decision && [architecture, ...(audit ? implementation : [])].some((d) => d && !done(d)))
      Object.assign(c, { status: "blocked", result: "前置交付未就绪，未调用该成员" });
    else try {
      const data = { 任务: c.title, 要求: c.brief };
      if (!decision && architecture) data.技术定案 = clip(architecture.result, 3000);
      if (audit) data.待核交付 = implementation.map((d) => "【" + d.agentId + "】\n" + clip(d.result, 6000)).join("\n");
      const instruction = decision
        ? "Deliver one ready-to-issue technical ruling (interfaces, permissions, compatibility, rollback), ≤1500 characters, no discussion."
        : audit ? "Read-only: check acceptance against the frozen deliverables; list defects, repro steps, test cases, untested items and missing material."
        : "Deliver the final text for the task within the constraints; implementers give only a patch plus self-tests.";
      c.result = await ask(c.id, c.agentId, c.title, instruction + " Never claim repo changes, tests or releases; never delegate. Answer in Chinese" +
        (decision ? "." : ", ≤800 characters unless the task sets a length."), data);
      c.status = "review";
    } catch (error) {
      Object.assign(c, { status: "failed", result: problem(error) });
    }
    queue.finishChild(job, c.id, c.status, c.result);
  }
  const rank = (c) => (c === architecture ? 0 : c.agentId === "tester" ? 2 : c.agentId === "review" ? 3 : 1);
  for (const n of [0, 1, 2, 3]) {
    const phase = pending.filter((c) => rank(c) === n);
    if (n > 1 && phase.length) flow.step(n === 2 ? "TESTING" : "REVIEW");
    for (let i = 0; i < phase.length; i += 2)
      if ((await Promise.allSettled(phase.slice(i, i + 2).map(deliver))).some((r) => r.status === "rejected")) fail("storage");
  }
  const failed = children.filter((c) => !done(c));
  if (failed.length) return queue.finish(job, "failed", "已交付 " + (children.length - failed.length) + "/" + children.length +
    " 项。重试仅补派未完成成员并汇总。\n" + failed.map((c) => c.agentId + " · " + c.result).join("\n"));
  flow.step("VALIDATING");
  if (economy && children.length === 1 && !messages.length) return queue.finish(job, "review", children[0].result);
  queue.progress(job, "成员已交付，技术负责人正在汇总");
  const share = Math.max(300, Math.floor(1000 / children.length));
  const summary = await ask(job.id, "tl", title, SUMMARY, { ...input, 上次结果: "",
    成员交付: children.map((c) => "【" + c.agentId + " · " + c.title + "】\n" + clip(c.result, share)).join("\n") }, { light: true, brief: "技术负责人：向客户汇报" });
  const report = summary.replace(/^AGENTDESK_SUMMARY\s*/i, "").trim();
  if (!report) fail("empty");
  queue.finish(job, "review", report);
}

export async function runWorker(projectId, id, deps) {
  const job = queue.claim(projectId, id), flow = job && getFlow(job);
  if (job) {
    const controller = new AbortController(), { deadline } = flow.data();
    const stop = setTimeout(() => controller.abort(), Math.min(2147483647, Math.max(1, deadline - Date.now())));
    const timer = setInterval(() => {
      try {
        if (job.revision) queue.permission(job);
        if (queue.heartbeat(job)) return;
      } catch {}
      controller.abort();
    }, 20000);
    try {
      await run(job, controller.signal, flow, deps);
    } catch (error) {
      if (queue.heartbeat(job)) queue.finish(job, "failed", Date.now() >= deadline ? "达到自动执行时限" : problem(error));
    } finally {
      clearTimeout(stop);
      clearInterval(timer);
    }
  }
}

if (import.meta.main && process.argv.length === 4) await runWorker(process.argv[2], process.argv[3]);
