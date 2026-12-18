// Shared by the task dialog, the decision center and local progress replies.
// Older checkpoints have no structured request. Use the current failed gate,
// never a verdict for a different revision, as the reason for intervention.
export const gateNames = { implementation: "代码实现", tester: "独立测试", review: "独立代码审查", tl: "TL 最终验收" };
export const reviewActions = { repair: "按复核意见修复", verify: "补充证据并重新验证" };
export function isProgressQuestion(text) {
  const query = text.trim().replace(/[，。？?！!\s]/g, "");
  if (query === "汇报一下当前进度") return true;
  const match = /^(?:请问|帮我看看|帮我查一下|请)?(?:我|我的)?(?:最新的?|最近的?|当前的?|这[个张]?|上[个一]个?)?(?:任务|需求|工单|单子)(.*)$/.exec(query);
  return !!match && /^(?:现在|目前)?的?(?:执行)?(?:进度|状态|情况|失败原因|为什么失败|为什么受阻|是否完成|完成了没|到哪[里一步]*|卡在哪[里一步]*)(?:如何|怎么样|到哪[里一步]*|卡在哪[里一步]*)?了?[吗呢]?$/.test(match[1]);
}
export function reviewInfo(f) {
  if (!f || f.shared || (f.phase !== "NEEDS_HUMAN_REVIEW" && !(f.phase === "BUDGET_EXHAUSTED" && f.intervention))) return;
  const failed = f.gates?.findLast(g => g.pass === false && g.codeVersion === f.codeVersion);
  const bug = f.bugs?.find(b => b.id === f.activeBug && b.status === "OPEN");
  if (!f.intervention && !/人工复核|仲裁暂停|仲裁后修复|修复上限|独立审查上限/.test(f.reason || "")) return;
  const gate = failed?.name ?? bug?.testId, name = f.intervention?.lookup ? "开发材料交付" : gateNames[gate] || gate || "执行流程";
  const decision = f.decisions?.findLast(d => d.bugId === (f.intervention?.lookup ? "LOOKUP" : bug?.id));
  const current = decision && decision.codeVersion === (bug?.codeVersion ?? f.codeVersion ?? f.base);
  const evidence = f.intervention?.evidence || failed?.evidence || bug?.evidence || f.reason;
  const items = f.intervention?.items?.length ? f.intervention.items :
    [...String(evidence).matchAll(/(?:补验|缺口|补测|阻断项|需确认|复现步骤)[：:]\s*([^\n]+)/g)].map(m => m[1]);
  const reason = f.intervention?.reason || (current && decision.reason) ||
    (/仲裁后修复/.test(f.reason) ? "旧规则限制了同一问题的再次仲裁，本轮没有获得新的仲裁结论。" : f.reason);
  const canVerify = !!(!f.intervention?.lookup && f.codeVersion && f.diffHash && f.gates?.[0]?.pass && f.gates[0].name === "implementation" &&
    f.gates[0].codeVersion === f.codeVersion && f.gates[0].evidence === f.diffHash && gate !== "implementation");
  const allowed = [...(f.requirements?.at(-1)?.paths ?? []), ...(f.lookupGrant?.readOnly ?? [])];
  const missingTests = [...new Set([...String(failed?.evidence ?? "").matchAll(/\/work\/repo\/([\w@./-]+):\d+:\d+\b/g)]
    .map(m => m[1]).filter(p => /(^|[./_-])(?:tests?|spec|__tests__|e2e)([./_-]|$)/i.test(p) &&
      !allowed.some(a => p === a || p.startsWith(a + "/"))))];
  return { name, reason, evidence, items: items.length ? items : [evidence || reason], decision, current, canVerify, missingTests };
}
