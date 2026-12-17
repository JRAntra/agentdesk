#!/usr/bin/env node
// Stand-in for claude, codex, agy and docker in tests. Logs each prompt and answers by call type.
const fs = require("node:fs"), path = require("node:path");
const cli = path.basename(process.argv[1]), args = process.argv.slice(2), log = path.join(process.env.HOME, "calls.jsonl");
const count = (name) => { const f = log + "." + name, n = Number(fs.existsSync(f) ? fs.readFileSync(f, "utf8") : 0); fs.writeFileSync(f, String(n + 1)); return n; };
if (args[0] === "--version") return console.log("1.0");
if (cli === "docker") {
  if (args[0] === "image" && args.includes('{{.Id}} {{index .Config.Labels "agentdesk.deps"}}')) {
    const name = args.at(-1);
    fs.appendFileSync(log + ".inspect", name + "\n");
    const label = fs.readFileSync(log + ".label", "utf8");
    if (!label) process.exit(1);
    return console.log("sha256:" + "b".repeat(64), label);
  }
  if (args[0] === "image") return console.log("sha256:" + "a".repeat(64));
  if (args[0] !== "run") return console.log("27.0.0");
  if (fs.existsSync(log + ".missing-dep")) {
    console.error("Error: Cannot find module 'jsdom'");
    process.exit(1);
  }
  if (count("docker")) return console.log("ok 1 - keep\nok 2 - shown");
  console.log("TAP version 13\nnot ok 1 - keep should be 301\n  expected: 301\n  actual: 300\n" + "log line\n".repeat(200));
  process.exit(1);
}
const raw = fs.readFileSync(0, "utf8");
let prompt = raw;
try { if (cli === "agy") prompt = JSON.parse(raw.split("\n")[0]).message.content; } catch {}
const has = (s) => prompt.includes(s), model = args[args.indexOf("--model") + 1];
const json = JSON.stringify;
const noChange = fs.existsSync(log + ".no-change");
function repair() {
  const n = count("repair");
  return json({ edits: [{ path: "src/app.js", old: n ? "const keep = 301;" : "const keep = 300;",
    new: n >= 2 ? "const keep = 302;" : "const keep = 301;" }] });
}
const [kind, answer] = has("AGENTDESK_CHAT") ? (has("AGENTDESK_LOOKUP") && has("在哪") ? ["lookup", 'AGENTDESK_LOOKUP {"files":["src/app.js"],"search":["keep"]}']
    : ["chat", "keep 在 src/app.js 第 2 行。\n" + (has("加一个") ? 'AGENTDESK_REQUIREMENT {"title":"导出日报","description":"导出 CSV"}' : "")])
  : has("AGENTDESK_PLAN") && has("No delegation.") ? ["plan", json({ analysis: "方案与验收条件", tasks: [] })]
  : has("AGENTDESK_PLAN") && has("可选角色\nfullstack\n") ? ["plan", json({ summary: "方案", tasks: [{ role: "fullstack", title: "实现", brief: "实现筛选" }] })]
  : has("AGENTDESK_PLAN") ? ["plan", json({ summary: "拆分", tasks: [{ role: "fullstack", title: "实现", brief: "实现筛选" }, { role: "review", title: "审查", brief: "核对" }] })]
  : has("AGENTDESK_SUMMARY") ? ["summary", "已完成方案与审查。"]
  : noChange && has('"focus"') ? ["design", json({ brief: "keep 为 302", focus: ["keep"] })]
  : noChange && has('"edits"') ? ["dev", repair()]
  : noChange && has('"suggestions"') && !has("+const keep = 302;") ? ["review", json({ pass: false, evidence: "keep 应为 302" })]
  : has('"edits"') && fs.existsSync(log + ".repeat") ? ["dev", json({ need: ["src/app.js:2"] })]
  : has('"edits"') && fs.existsSync(log + ".distinct") && !has("THIRD_FILE") ?
      ["dev", json({ need: ["src/part" + count("distinct-count") + ".js"] })]
  : has('"edits"') && fs.existsSync(log + ".material-mode") && count("material") === 0 ? ["dev", json({ edits: [], files: [], need: ["app.js"] })]
    : has('"edits"') ? ["dev", json({ edits: [count("dev") ? { path: "src/app.js", old: "const shown = 80;", new: "const shown = 81;" } : { path: "src/app.js", old: "const keep = 300;", new: "const keep = 301;" }], files: [] })]
  : has('"approved"') && fs.existsSync(log + ".interrupt-validation") ? ["validate", "{}"]
  : has('"approved"') ? ["validate", json({ approved: true, summary: "通过" })]
  : has('"suggestions"') ? ["review", json({ pass: true, evidence: "无回归", suggestions: ["补注释"] })]
  : has('"pass"') ? ["tester", json({ pass: true, evidence: "覆盖两项" })]
  : has('"focus"') ? ["design", json({ brief: "调整常量", acceptance: ["keep 为 301", "shown 为 81"], dependencies: [], architecture: false, files: [], focus: ["keep", "shown"] })]
  : ["member", "方案：增加成员筛选。自测：选择成员只显示其记录。"];
const instructions = args.find(a => a.startsWith("model_instructions_file="));
const compact = instructions && fs.readFileSync(JSON.parse(instructions.split("=")[1]), "utf8");
fs.appendFileSync(log, json({ cli, kind, prompt, answer, compact, readOnly: args.includes("read-only") }) + "\n");
const tokens = Math.ceil(prompt.length / 3);
if (cli === "claude") console.log(json({ result: answer, modelUsage: { [model]: {} }, usage: { input_tokens: tokens, output_tokens: 20 } }));
else if (cli === "codex") console.log(json({ type: "item.completed", item: { type: "agent_message", text: answer } }) + "\n" + json({ type: "turn.completed", usage: { total_tokens: tokens }, model }));
else console.log(json({ event: "init", init: { model } }) + "\n" + json({ event: "result", result: { status: "SUCCESS", response: answer, stats: { totalTokens: tokens } } }));
