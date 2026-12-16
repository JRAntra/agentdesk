import { createHash } from "node:crypto";
import { check } from "./policy.mjs";

export const digest = (value) => createHash("sha256").update(value).digest("hex");

// Titles, code versions, timestamps and model explanations cannot make a new issue.
// Prefer a stable failing test identifier over framework-specific error strings.
export function bugFingerprint({ kind, testId, component, evidence }) {
  const text = evidence ?? "";
  const test = text.match(/^\s*(?:not ok \d+\s*-|FAIL|✗|×)\s+([^\n]{1,180})/im)?.[1];
  const exception = text.match(/\b\w*(?:Error|Exception)\b/)?.[0];
  const signature = (test || exception || kind)
    .replace(/\b(?:[a-f0-9]{8,}|\d+(?:\.\d+)?(?:ms|s)?)\b/gi, "#")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return digest(JSON.stringify([kind, testId, component, signature]));
}

export function registerBug(data, failure) {
  const fingerprint = bugFingerprint(failure);
  const bugs = structuredClone(data.bugs);
  let bug = bugs.find((item) => item.fingerprint === fingerprint);
  const duplicate = !!bug;
  if (!bug) {
    bug = {
      id: "BUG-" + (bugs.length + 1),
      fingerprint,
      kind: failure.kind,
      requirementVersion: data.requirements.at(-1)?.version,
      testId: failure.testId,
      component: failure.component,
      title: failure.title,
      retryCount: 0,
      noProgressCount: 0,
      disputeCount: 0,
      arbitrationCount: 0,
      postFixes: 0,
      attemptedSolutions: [],
      observations: [],
    };
    bugs.push(bug);
  }
  const { codeVersion, evidence } = failure;
  if (bug.status === "VERIFIED")
    check(
      codeVersion !== bug.verifiedAt || bug.evidence !== evidence,
      "已核验问题需要新的复现证据才能重开",
    );
  const repeat = bug.attemptedSolutions.includes(codeVersion);
  if (duplicate) {
    bug.noProgressCount++;
    if (["review", "tester", "tl"].includes(bug.kind)) bug.disputeCount++;
  }
  Object.assign(bug, { status: "OPEN", codeVersion, evidence });
  bug.attemptedSolutions.push(codeVersion);
  bug.observations.push({ at: new Date().toISOString(), codeVersion, evidence });
  return { bug, bugs, repeat };
}

export function addGate(flow, name, pass, evidence) {
  if (!flow) return;
  const { gates = [], codeVersion } = flow.data();
  const next = [...gates, { name, pass, evidence, codeVersion }];
  flow.update({ gates: next });
}

export function validateCompletion(data, required, version) {
  check(
    typeof version === "string" &&
      /^[a-f0-9]{40,64}$/.test(version) &&
      data.codeVersion === version &&
      data.requirements.at(-1)?.locked &&
      required.length &&
      JSON.stringify(required) === JSON.stringify(data.requirements.at(-1).requiredGates),
    "最终版本与需求或审查证据不一致",
  );
  for (const name of required) {
    const gate = data.gates.findLast((g) => g.name === name);
    check(
      gate?.pass === true && gate.codeVersion === version && gate.evidence,
      "缺失当前版本的验收证据：" + name,
    );
  }
  // A previously failing test is only resolved if that exact gate now passes.
  return data.bugs.map((bug) => {
    check(required.includes(bug.testId), "仍有未完成验证的阻塞项");
    return { ...bug, status: "VERIFIED", verifiedAt: version };
  });
}

export async function requestArbitration({ flow, bug, bugs, ask, stage, finishStage, patch }) {
  const data = flow.data();
  check(
    bug.arbitrationCount < Math.min(flow.config.maxArbitrations, 1),
    "仲裁后修复未通过，需要人工复核",
  );
  bug.arbitrationCount++;
  flow.step("ARBITRATION", { bugs });
  const id = stage("arbitrator", "独立仲裁", bug.id + " · " + bug.testId);
  const raw = await ask(
    id,
    "arbitrator",
    "独立仲裁",
    '仅依据冻结需求、问题历史、差异和测试结果独立裁定。不得修改需求、放行或增加额度。仅输出 JSON {"decision":"FIX_REQUIRED | INVALID_BUG | TEST_CASE_INCORRECT | ENVIRONMENT_ISSUE | REQUIREMENT_AMBIGUOUS | HUMAN_REVIEW_REQUIRED","reason":"证据和行动建议"}。',
    {
      requirement: data.requirements.at(-1),
      bug: { ...bug, observations: bug.observations.slice(-2) },
      patch: patch?.slice(0, 12000),
      decisions: data.decisions.slice(-3),
    },
  );
  let answer;
  try {
    answer = JSON.parse(raw);
  } catch {}
  check(
    [
      "FIX_REQUIRED",
      "INVALID_BUG",
      "TEST_CASE_INCORRECT",
      "ENVIRONMENT_ISSUE",
      "REQUIREMENT_AMBIGUOUS",
      "HUMAN_REVIEW_REQUIRED",
    ].includes(answer?.decision) &&
      typeof answer.reason === "string" &&
      answer.reason.trim() &&
      answer.reason.length <= 2000,
    "仲裁无有效结论，需要人工复核",
  );
  const decision = {
    id: "DEC-" + (data.decisions.length + 1),
    bugId: bug.id,
    codeVersion: bug.codeVersion,
    decision: answer.decision,
    reason: answer.reason,
  };
  flow.update({ decisions: [...data.decisions, decision] });
  finishStage(id, decision.decision + " · " + decision.reason);
  // No model verdict can waive a failed executable gate or authorize editing a test.
  check(
    decision.decision === "FIX_REQUIRED",
    "仲裁暂停 · " + decision.decision + " · " + decision.reason,
  );
  check(bug.postFixes < Math.min(1, flow.config.maxPostFix), "仲裁后修复额度不足");
  bug.postFixes++;
  return decision.reason;
}

export async function triage(options) {
  const { flow, failure } = options;
  const data = flow.data();
  const cfg = flow.config;
  const { bugs, bug, repeat } = registerBug(data, failure);
  const stalled = data.activeBug && !failure.progress ? (data.stalled ?? 0) + 1 : 0;
  flow.step("TRIAGE", { bugs, activeBug: bug.id, stalled });
  check(
    !data.bugs.some((item) => item.id === data.activeBug && item.postFixes && !failure.progress),
    "仲裁后修复仍未通过，需要人工复核",
  );
  check(data.repairs < cfg.maxRepairs, "已达到功能修复上限，已保留现场");
  let advice = "";
  if (
    repeat ||
    bug.retryCount >= cfg.maxBugFixes ||
    bug.noProgressCount >= cfg.maxNoProgress ||
    stalled >= cfg.maxNoProgress ||
    bug.disputeCount >= cfg.maxDisputes
  ) {
    advice = await requestArbitration({ ...options, bugs, bug });
  }
  check(
    !["review", "tl"].includes(failure.kind) || (data.reviews ?? 0) < cfg.maxReviews,
    "达到独立审查上限，需要人工复核",
  );
  bug.retryCount++;
  flow.step("FIXING", { bugs, repairs: data.repairs + 1 });
  return advice;
}
