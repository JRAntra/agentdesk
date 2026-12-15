// Only constants from this table become command-line arguments.
const common = ["low", "medium", "high", "xhigh"];
const codex = [...common, "max", "ultra"];
const astra = [...codex, "persistent"];
export const catalog = Object.freeze(
  [
    ["OpenAI", "GPT-6.3 Astra", "codex", "gpt-6.3-astra", astra],
    ["OpenAI", "GPT-6.2 Sol", "codex", "gpt-6.2-sol", codex],
    ["OpenAI", "GPT-6.2 Astra", "codex", "gpt-6.2-astra", astra],
    ["OpenAI", "GPT-6.1 Terra", "codex", "gpt-6.1-terra", codex],
    ["OpenAI", "GPT-6.1 Sol", "codex", "gpt-6.1-sol", codex],
    ["OpenAI", "GPT-6 Sol", "codex", "gpt-6-sol", codex],
    ["OpenAI", "GPT-6 Astra", "codex", "gpt-6-astra", codex],
    [
      "OpenAI",
      "GPT-6 Luna",
      "codex",
      "gpt-6-luna",
      ["low", "medium", "high", "xhigh", "max"],
    ],
    [
      "OpenAI",
      "GPT-5.6 Luna",
      "codex",
      "gpt-5.6-luna",
      ["low", "medium", "high", "xhigh", "max"],
    ],
    ["Anthropic", "Claude Opus 5.5", "claude", "claude-opus-5-5", [...common, "max"]],
    ["Google", "Gemini 4 Hydrogen", "gemini", "gemini-4-hydrogen", common],
  ].map(([provider, model, cli, id, efforts]) =>
    Object.freeze({ provider, model, cli, id, efforts: Object.freeze(efforts) }),
  ),
);
export function entryFor({ provider, model }) {
  const name =
    provider === "Google" && /^Gemini 4 Hydrogen (High|XHigh)$/.test(model)
      ? "Gemini 4 Hydrogen"
      : model;
  return catalog.find(
    (entry) =>
      entry.provider === provider && (entry.model === name || entry.id === name),
  );
}
export function resolveRoute(member) {
  const entry = entryFor(member);
  if (!entry) throw new Error("请从派工目录中选择提供商和模型");
  const effort = member.effort;
  if (!entry.efforts.includes(effort))
    throw new Error("所选模型不支持这个 Effort 等级");
  return Object.freeze({
    provider: entry.cli,
    model: entry.cli === "gemini" ? entry.id + "-" + effort : entry.id,
    effort,
  });
}
export function routingKey(member) {
  return JSON.stringify([
    member.provider,
    member.model,
    member.effort,
    ...(member.account && member.account !== "default" ? [member.account] : []),
  ]);
}

// A pre-1.2 custom label was never consent to route work to another provider.
export function approvedRoute(member, defaults) {
  const preset = defaults.find((a) => a.id === member.id);
  if (
    member.dispatchVersion !== 1 &&
    (!preset || routingKey(preset) !== routingKey(member))
  )
    throw new Error("请确认派工设置");
  return resolveRoute(member);
}

export const platforms = Object.freeze(
  [
    ["claude", "Anthropic · Claude Code", "claude auth login"],
    ["codex", "OpenAI · ChatGPT / Codex", "codex login"],
    ["gemini", "Google · Gemini / Antigravity", "agy login"],
    ["copilot", "GitHub Copilot", "copilot login"],
    ["cursor", "Cursor", "cursor-agent login"],
    ["opencode", "OpenCode", "opencode auth login"],
    ["deepseek", "DeepSeek · OpenCode", "opencode auth login deepseek"],
    ["xai", "xAI · Grok / OpenCode", "opencode auth login xai"],
    ["mistral", "Mistral · OpenCode", "opencode auth login mistral"],
    ["moonshotai", "Moonshot · Kimi / OpenCode", "opencode auth login moonshotai"],
  ].map(([id, name, command]) => Object.freeze({ id, name, command })),
);
