// V7 domain rules. No model, database or operating-system calls.
import { check, valid, digest, safePath } from "./util.mjs";

export const defaults = Object.freeze({ risk: "balanced", target: "workspace", build: "build", output: "dist",
  macScheme: "", merged: false, revision: "" });
export const targets = { workspace: ["workspace"], web: ["web"], mac: ["mac"], both: ["web", "mac"] };
export function preferences(db, project) {
  const row = db.prepare("SELECT json FROM workflowSettings WHERE project=?").get(project);
  return row ? JSON.parse(row.json) : { ...defaults };
}
export function savePreferences(db, project, input) {
  const { risk, target, build, output, macScheme, merged } = input.settings ?? {};
  check(input.revision === preferences(db, project).revision, "项目流程设置已更新，请刷新");
  check(["balanced", "conservative", "fast"].includes(risk) && Object.hasOwn(targets, target) && typeof merged === "boolean");
  check(typeof build === "string" && /^[a-zA-Z0-9_][\w.:-]{0,70}$/.test(build) && safePath(output) &&
    typeof macScheme === "string" && (!macScheme || /^[\w][\w .-]{0,79}$/.test(macScheme)), "请检查构建脚本名、产物路径和 Scheme");
  check(target === "workspace" || input.confirmed === true, "请先授权本机验收环境");
  check(!targets[target].includes("mac") || macScheme.trim(), "请提供 Xcode Scheme 或 AgentDesk");
  const updated = { risk, target, build, output, macScheme: macScheme.trim(), merged };
  const revision = digest(JSON.stringify(updated));
  db.prepare("INSERT OR REPLACE INTO workflowSettings VALUES(?,?)").run(project, JSON.stringify({ ...updated, revision }));
}
const text = (s, limit = 500) => (check(valid(s, limit), "模型缺少有效的结构化说明"), s.trim());
const strings = (xs, min = 0, max = 20) => {
  check(Array.isArray(xs) && xs.length >= min && xs.length <= max, "验收项或清单数量无效");
  const items = xs.map(x => text(x));
  check(new Set(items).size === items.length, "验收项或清单重复");
  return items;
};
export function boundaries(entries,must,source) {
  check(Array.isArray(entries) && entries.length <= (source==="Tester"?3:5),"边界项过多，请只保留影响用户行为的决定");
  return entries.map(e=>{
    check(Number.isInteger(e?.must) && e.must>=1 && e.must<=must.length,"边界项未绑定 Must");
    return {must:e.must,behavior:text(e.behavior,180),source};
  });
}
export function parsePlan(raw, settings) {
  if (raw?.question) return { question: text(raw.question, 1800) };
  const goal = text(raw?.goal, 1600), must = strings(raw.must, 1), checklist = strings(raw.checklist, 1, 30);
  check(typeof raw.lowRisk === "boolean", "缺少风险判断");
  const split = raw.parts ?? [];
  check(Array.isArray(split) && split.length <= 8, "拆票超出范围");
  const parts = split.length > 1 ? split.map((p, i) => {
    check(["delivery", "dependency", "parallel"].includes(p?.reason) && Array.isArray(p.needs) &&
      p.needs.every(n => Number.isInteger(n) && n > 0 && n <= i), "拆票须提供必要理由，依赖只能指向已排程的前序票");
    check(Array.isArray(p.items) && p.items.length && p.items.every(n => Number.isInteger(n) && n > 0 && n <= checklist.length), "拆票清单编号无效");
    return { title: text(p.title, 100), reason: p.reason, needs: p.needs, items: p.items };
  }) : [{ title: goal.slice(0, 100), needs: [], items: checklist.map((_, i) => i + 1) }];
  const ids = parts.flatMap(p => p.items);
  check(ids.length === checklist.length && new Set(ids).size === checklist.length, "每一项清单必须且只能归属一张票");
  return { goal, must, edges:boundaries(raw.edges??[],must,"TL"), should: strings(raw.should ?? []), optional: strings(raw.optional ?? []), excluded: strings(raw.excluded ?? []),
    checklist, parts, platforms: targets[settings.target], lowRisk: raw.lowRisk && settings.target !== "both" && parts.length === 1 };
}

// An executable assertion accompanies each acceptance point. Only a container can run the generated suite.
export function freeze(raw, plan, repair) {
  check(Array.isArray(raw?.cases) && raw.cases.length >= (repair ? 1 : plan.must.length) && raw.cases.length <= 48, "测试方案未覆盖全部必需行为");
  // Older confirmed plans keep their contract. New plans have a fixed envelope
  // of one case per Must and platform, plus independent deliveries if needed.
  const bounded=Array.isArray(plan.edges);
  if(bounded) {
    const limit=repair?repair.work.length:Math.max(plan.must.length*plan.platforms.length,plan.parts.length);
    check(raw.cases.length<=limit,"测试超出已确认范围，新增场景须进入待办");
  }
  const cases = raw.cases.map((t, i) => {
    const issue = repair?.work.find(item => item.id === t?.issue);
    check(Number.isInteger(t?.must) && t.must >= (repair ? 0 : 1) && t.must <= plan.must.length && plan.platforms.includes(t.platform), "测试未绑定有效验收项或平台");
    if (repair) check(issue && issue.must === t.must && issue.platform === t.platform, "回归测试超出修复票范围");
    const code = (raw.prelude ? text(raw.prelude, 6000) + "\n" : "") + text(t.code, 12000);
    check(/node:assert/.test(code) && /node:test/.test(code) && /\bassert[.(]/.test(code) &&
      !/\.(skip|todo|only)\b|\bprocess\.exit\b/.test(code), "冻结测试需要可执行的 node:test 断言，不能跳过用例");
    const part = repair?.part ?? (plan.parts.length === 1 ? 1 : t.part);
    check(Number.isInteger(part) && part > 0 && part <= plan.parts.length, "测试未归属开发票");
    if(bounded && !repair && plan.edges.length){
      const refs=plan.edges.flatMap((e,j)=>e.must===t.must?[j+1]:[]);
      const actual=t.edges??[];
      check(Array.isArray(actual) && actual.length===refs.length && refs.every(n=>actual.includes(n)), "测试遗漏已确认边界或引用了未确认场景");
    }
    return { id: (repair ? repair.id + "-" : "") + "C" + (i + 1), part, issue: issue?.id,
      must: t.must, platform: t.platform, input: text(t.input), expected: text(t.expected), code };
  });
  if (repair) {
    check(repair.work.every(item => cases.some(c => c.issue === item.id)), "缺少修复票的回归测试");
  } else {
    check(plan.must.every((_, i) => plan.platforms.every(p => cases.some(c => c.must === i + 1 && c.platform === p))),
      "冻结测试缺少平台或必需行为");
    check(plan.parts.every((_, i) => cases.some(c => c.part === i + 1)), "存在未覆盖的开发票");
  }
  check(cases.reduce((n, c) => n + c.code.length, 0) <= 96000, "测试超过单次可验证范围");
  return { hash: digest(JSON.stringify(cases)), cases };
}
export function finding(raw, plan) {
  const platform = raw?.platform, must = raw?.must;
  check(plan.platforms.includes(platform) && Number.isInteger(must) && must >= 0 && must <= plan.must.length, "发现未指明平台或验收项");
  check(["P0", "P1", "P2", "P3", "idea"].includes(raw.level), "缺陷级别无效");
  const action = text(raw.action, 200), actual = text(raw.actual, 500);
  const key = digest(JSON.stringify([must, platform, action, actual]).normalize("NFKC").toLowerCase().replace(/\s+/g, ""));
  const item = { key, platform, must, action, actual, level: raw.level, evidence: text(raw.evidence, 800) };
  if (must) item.level = ["P0", "P1"].includes(raw.level) ? raw.level : "P1";
  return item;
}
export function decide(issue, ruling, policy) {
  if (issue.level === "idea" && !issue.must) return { status: "backlog", reason: "未纳入已确认范围" };
  if (issue.must || ["P0", "P1"].includes(issue.level)) return { status: "fix", reason: "违反必需行为或存在重大影响" };
  check(ruling && ["fix", "defer", "accept"].includes(ruling.status), "缺少独立风险裁定");
  const reason = text(ruling.reason, 800), workaround = ruling.workaround ? text(ruling.workaround, 400) : "";
  const allowed = ruling.nonCore === true && (issue.level === "P3" ||
    (policy !== "conservative" && ruling.limited === true && ruling.reversible === true &&
      (policy === "fast" || (policy === "balanced" && workaround && ruling.costExceedsBenefit === true))));
  return { status: allowed ? ruling.status : "fix", reason: allowed ? reason : "超出风险容忍度，必须修复", workaround };
}
export function verdict(raw, version, suite, plan, role) {
  check(typeof raw?.pass === "boolean" && raw.version === version && Array.isArray(raw.findings) && raw.findings.length <= 24,
    "缺少同一候选版本的独立结论");
  const findings = raw.findings.map(f => finding(f, plan));
  if (role === "tester") {
    check(Array.isArray(raw.results), "缺少逐项测试证据");
    const seen = new Set();
    for (const r of raw.results) {
      const c = suite.cases.find(x => x.id === r?.id);
      check(c && !seen.has(c.id) && typeof r.pass === "boolean", "测试编号重复或结论无效");
      seen.add(c.id);
      text(r.evidence, 800);
      if (!r.pass) check(!raw.pass && findings.some(f => f.must === c.must && f.platform === c.platform), "失败用例与测试结论冲突");
    }
    if (seen.size !== suite.cases.length) {
      check(!raw.pass || !findings.some(f => f.must || ["P0", "P1"].includes(f.level)), "通过结论与阻断证据冲突");
      return { missing: true, findings, evidence: "缺少逐项验证", results: raw.results };
    }
  }
  check(raw.pass || findings.some(f => f.level !== "idea"), "否决必须附可复核的原范围缺陷");
  check(!raw.pass || !findings.some(f => f.must || ["P0", "P1"].includes(f.level)), "通过结论与阻断证据冲突");
  return { pass: raw.pass, findings, evidence: text(raw.evidence, 2000), results: raw.results };
}
export function consume(v, name) {
  check(Array.isArray(v.operations) && Number.isSafeInteger(v.operationLimit) && v.operationLimit > 0 &&
    v.operationLimit <= 5000 && v.remaining + v.operations.length === v.operationLimit, "自动操作账本不一致，停止派工");
  check(Number.isSafeInteger(v.remaining) && v.remaining > 0, "计划的自动操作额度耗尽");
  v.remaining--;
  v.operations.push({ name, at: Date.now(), number: v.operations.length + 1 });
}
export function sessionFor(v, route) {
  const key = [route.provider, route.account ?? "default", route.model].join("/");
  const prior = v.sessions.at(-1);
  if (!prior || prior.key !== key || prior.characters >= 96000) {
    const reason = !prior ? "首次开发" : prior.key !== key ? "切换模型" : "上下文过长";
    v.sessions.push({ id: "D" + (v.sessions.length + 1), key, reason, characters: 0, notes: prior?.notes.slice(-1) ?? [] });
  }
  return v.sessions.at(-1);
}
