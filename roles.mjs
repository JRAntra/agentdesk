// Project templates are copied on creation. The project roster is the source of dispatch settings.
const original = [
  [
    "tl",
    "技术负责人",
    "OpenAI",
    "GPT-6.3 Astra",
    "接收客户需求，协调专业角色，核验交付并汇总重大决策。",
  ],
  [
    "ba",
    "需求分析",
    "OpenAI",
    "GPT-6.3 Astra",
    "明确用户目标、业务规则、例外和验收标准。",
  ],
  [
    "architect",
    "系统架构",
    "Anthropic",
    "Claude Opus 5.5",
    "设计接口、数据与运维方案，评估兼容性和成本。",
  ],
  [
    "ux",
    "交互设计",
    "Google",
    "Gemini 4 Hydrogen High",
    "设计用户流程、页面状态、无障碍与文案。",
  ],
  [
    "frontend",
    "前端开发",
    "Anthropic",
    "Claude Opus 5.5",
    "编写前端页面和交互，补充页面测试。",
  ],
  [
    "backend",
    "后端开发",
    "Anthropic",
    "Claude Opus 5.5",
    "实现接口、权限、数据存储及服务端测试。",
  ],
  [
    "review",
    "独立审查",
    "OpenAI",
    "GPT-6.3 Astra",
    "独立检查代码差异、架构约束与回归风险。",
  ],
  [
    "qa",
    "质量测试",
    "OpenAI",
    "GPT-6.2 Sol",
    "按验收标准独立实测，记录证据并复测修复。",
  ],
  [
    "visual_qa",
    "体验复核",
    "Google",
    "Gemini 4 Hydrogen High",
    "复核页面观测记录，标记需实测的交互疑点。",
  ],
  [
    "content",
    "课程设计",
    "Google",
    "Gemini 4 Hydrogen XHigh",
    "整理先修依赖、课程和练习草稿，提交真人审核。",
  ],
  ["refactor", "代码重构", "Anthropic", "Claude Opus 5.5", "优化结构并验证行为不变。"],
].map(([id, name, provider, model, description]) => ({
  id,
  name,
  provider,
  model,
  description,
  effort: ["ba", "review", "qa"].includes(id)
    ? "medium"
    : id === "content"
      ? "xhigh"
      : "high",
}));

// Keep the original approval baseline for existing, unrelated projects.
export const routeDefaults = [
  ...original,
  { ...original.find((a) => a.id === "frontend"), id: "fullstack" },
];
const legacyReview =
  "在隔离会话检查冻结版本，设计并验证正反用例，复测缺陷。交付复现证据、风险和未测项，不修改被审实现。";
const mandates = {
  tl: [
    "技术负责人兼需求分析",
    "唯一对客窗口。定义目标、用户、范围、例外和可验证的验收条件，裁定方案、拆单、验收及日报。重大权益或范围变化交客户决定。",
  ],
  architect: [
    "系统架构",
    "仅在跨模块、接口、数据或运维风险出现时定技术约束。交付接口契约、兼容和回滚条件，向 TL 负责，不改业务规则。",
  ],
  fullstack: [
    "全栈开发",
    "按定案贯通界面、接口、权限与存储，交付实现及前后端自测证据。不得改契约、扩大范围或独立验收。",
  ],
  ux: [
    "交互设计与体验复核",
    "把已定流程细化为页面状态、文案和无障碍规格，对照实际页面复核偏差。提交体验证据，不能代替独立验收。",
  ],
  tester: [
    "独立测试",
    "按锁定的验收条件设计正反测试，核对运行证据，记录复现步骤与回归结果。不能修改业务要求或用推测代替实测。",
  ],
  review: [
    "独立代码审查",
    "独立检查冻结差异、安全、架构与维护性，区分阻塞项、非阻塞项和建议。不能改写实现或替代测试证据。",
  ],
  content: [
    "课程设计",
    "按已定学习目标编排先修、讲解、练习和评量草稿，列出依据与待核实项。必须由真人批准，不自行发布。",
  ],
  refactor: [
    "代码重构",
    "仅在单独授权的范围内调整结构，提供前后行为对照及回归证据。不得夹带功能、改变对外契约或与全栈争写。",
  ],
  arbitrator: [
    "独立仲裁",
    "仅在争议或重复失败时独立核对锁定需求、历史裁决和实测证据。不能增加预算、修改需求、豁免安全问题或直接放行。",
  ],
  summarizer: [
    "交接摘要",
    "按需压缩上下文，保留版本、决策、未解决事项和证据引用。不执行操作或改变状态。",
  ],
};
const newProfiles = [
  ["tester", "GPT-6.2 Sol", "medium"],
  ["arbitrator", "GPT-6.3 Astra", "xhigh"],
  ["summarizer", "GPT-5.6 Luna", "low"],
];
for (const [id, model, effort] of newProfiles) {
  const [name, description] = mandates[id];
  routeDefaults.push({ id, name, description, provider: "OpenAI", model, effort });
}
export const defaultAgents = Object.entries(mandates).map(
  ([id, [name, description]]) => ({
    ...routeDefaults.find((a) => a.id === id),
    ...(id === "review" ? { effort: "high", dispatchVersion: 1 } : {}),
    ...(id === "content"
      ? { model: "Gemini 4 Hydrogen", effort: "medium", dispatchVersion: 1 }
      : {}),
    name,
    description,
  })
);

export function consolidate(agents) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const next = [];
  for (const def of defaultAgents) {
    const agent =
      byId.get(def.id) ??
      (def.id === "fullstack"
        ? (byId.get("frontend") ?? byId.get("backend"))
        : undefined);
    if (agent)
      next.push({
        ...agent,
        id: def.id,
        name: def.name,
        description: def.description,
      });
  }
  return next.concat(agents.filter((a) => !routeDefaults.some((d) => d.id === a.id)));
}

// Only upgrade matching version 1 defaults in the original Sample project.
const previous = new Map([
  ["frontend", ["OpenAI", "GPT-6.2 Sol"]],
  ["backend", ["OpenAI", "GPT-6.3 Astra"]],
  ["refactor", ["OpenAI", "GPT-6.2 Sol"]],
  ["ba", ["Anthropic", "Claude Opus 5.5"]],
  ["review", ["Anthropic", "Claude Opus 5.5"]],
]);
export function upgradeRoster(agents, defaults = routeDefaults) {
  const byID = new Map(defaults.map((d) => [d.id, d]));
  return agents.map((agent) => {
    const out = { ...agent };
    const def = byID.get(out.id);
    if (!def || out.dispatchVersion === 1) return out;
    const old = previous.get(out.id);
    if (old && out.provider === old[0] && out.model === old[1]) {
      out.provider = def.provider;
      out.model = def.model;
    }
    if (out.effort == null && out.provider === def.provider && out.model === def.model)
      out.effort = def.effort;
    return out;
  });
}

// Do not infer consent to fill out an empty or bespoke team. Only extend the
// former standard seven-role roster; keep local accounts and routing intact.
export function upgradeV3(agents) {
  const ids = new Set(agents.map((a) => a.id));
  const standard = [
    "tl",
    "architect",
    "ux",
    "fullstack",
    "content",
    "refactor",
    "review",
  ];
  if (!standard.every((key) => ids.has(key))) return agents;
  const expanded = agents.map((a) => {
    if (
      a.id !== "review" ||
      a.name !== "独立审查与测试" ||
      a.description !== legacyReview
    )
      return a;
    return { ...a, name: mandates.review[0], description: mandates.review[1] };
  });
  for (const [key] of newProfiles) {
    if (!ids.has(key)) expanded.push({ ...defaultAgents.find((a) => a.id === key) });
  }
  return expanded;
}
