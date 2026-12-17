// Import-free: the UI bundles this file. Only constants from these tables become CLI arguments.
const common = "low medium high xhigh".split(" "), codex = [...common, "max", "ultra"], astra = [...codex, "persistent"], luna = [...common, "max"];
export const providerName = { codex: "OpenAI", claude: "Anthropic", gemini: "Google" };
// CLI model ids are the lowercased names unless given.
export const catalog = Object.freeze([
  ["GPT-6.3 Astra", astra], ["GPT-6.2 Sol", codex], ["GPT-6.2 Astra", astra], ["GPT-6.1 Terra", codex], ["GPT-6.1 Sol", codex], ["GPT-6 Sol", codex],
  ["GPT-6 Astra", codex], ["GPT-6 Luna", luna], ["GPT-5.6 Luna", luna], ["Claude Opus 5.5", luna, "claude-opus-5-5"], ["Gemini 4 Hydrogen", common],
].map(([model, efforts, id = model.toLowerCase().replaceAll(" ", "-")]) => {
  const cli = id.startsWith("gpt-") ? "codex" : id.split("-")[0];
  return Object.freeze({ provider: providerName[cli], model, cli, id, efforts: Object.freeze(efforts) });
}));
export const platforms = Object.freeze([
  ["claude", "Anthropic · Claude Code", "claude auth login"],
  ["codex", "OpenAI · ChatGPT / Codex", "codex login"],
  ["gemini", "Google · Gemini / Antigravity", "agy login"],
].map(([id, name, command]) => Object.freeze({ id, name, command })));

export function entryFor({ provider, model }) {
  const name = provider === "Google" && /^Gemini 4 Hydrogen (High|XHigh)$/.test(model) ? "Gemini 4 Hydrogen" : model;
  return catalog.find((e) => e.provider === provider && (e.model === name || e.id === name));
}
export function resolveRoute(member, effort = member.effort) {
  const entry = entryFor(member);
  if (!entry) throw new Error("请从派工目录中选择提供商和模型");
  if (!entry.efforts.includes(effort)) throw new Error("所选模型不支持这个 Effort 等级");
  return Object.freeze({ provider: entry.cli, model: entry.cli === "gemini" ? entry.id + "-" + effort : entry.id, effort });
}
export const routingKey = (m) => JSON.stringify([m.provider, m.model, m.effort, ...(m.account && m.account !== "default" ? [m.account] : [])]);

export const routeDefaults = Object.entries({
  "OpenAI:GPT-6.3 Astra": "tl:high ba:medium review:medium arbitrator:xhigh", "OpenAI:GPT-6.2 Sol": "qa:medium tester:medium",
  "OpenAI:GPT-5.6 Luna": "summarizer:low", "Anthropic:Claude Opus 5.5": "architect:high frontend:high backend:high refactor:high fullstack:high",
  "Google:Gemini 4 Hydrogen High": "ux:high visual_qa:high", "Google:Gemini 4 Hydrogen XHigh": "content:xhigh",
}).flatMap(([route, roles]) => {
  const [provider, model] = route.split(":");
  return roles.split(" ").map((r) => { const [id, effort] = r.split(":"); return { id, provider, model, effort }; });
});
export function approvedRoute(member) {
  const preset = routeDefaults.find((a) => a.id === member.id);
  if (member.dispatchVersion !== 1 && (!preset || routingKey(preset) !== routingKey(member))) throw new Error("请确认派工设置");
  return resolveRoute(member);
}

const mandates = {
  tl: ["技术负责人兼需求分析", "唯一对客窗口。定义目标、用户、范围、例外和可验证的验收条件，裁定方案、拆单、验收及日报。重大权益或范围变化交客户决定。"],
  architect: ["系统架构", "仅在跨模块、接口、数据或运维风险出现时定技术约束。交付接口契约、兼容和回滚条件，向 TL 负责，不改业务规则。"],
  fullstack: ["全栈开发", "按定案贯通界面、接口、权限与存储，交付实现及前后端自测证据。不得改契约、扩大范围或独立验收。"],
  ux: ["交互设计与体验复核", "把已定流程细化为页面状态、文案和无障碍规格，对照实际页面复核偏差。提交体验证据，不能代替独立验收。"],
  tester: ["独立测试", "按锁定的验收条件设计正反测试，核对运行证据，记录复现步骤与回归结果。不能修改业务要求或用推测代替实测。"],
  review: ["独立代码审查", "独立检查冻结差异、安全、架构与维护性，区分阻塞项、非阻塞项和建议。不能改写实现或替代测试证据。"],
  content: ["课程设计", "按已定学习目标编排先修、讲解、练习和评量草稿，列出依据与待核实项。必须由真人批准，不自行发布。"],
  refactor: ["代码重构", "仅在单独授权的范围内调整结构，提供前后行为对照及回归证据。不得夹带功能、改变对外契约或与全栈争写。"],
  arbitrator: ["独立仲裁", "触发仲裁后，逐轮对比代码变化、锁定需求和实测证据。无进展、陷入循环或证据不足时要求人工复核。不能增加预算、修改需求、豁免安全问题或直接放行。"],
};
const presets = { review: { effort: "high" }, content: { model: "Gemini 4 Hydrogen", effort: "medium" } };
export const defaultAgents = Object.entries(mandates).map(([id, [name, description]]) => {
  const { provider, model, effort } = routeDefaults.find((a) => a.id === id);
  return { id, name, provider, model, effort, ...presets[id], description, dispatchVersion: 1 };
});
export const roleBrief = (id) => mandates[id]?.[1] ?? "按本次任务说明完成独立专业工作。";
