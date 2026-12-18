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
  if (fs.existsSync(log + ".v7")) {
    const frozen = args.find(x => x.endsWith(",dst=/frozen,readonly"));
    const web = args.find(x => x.endsWith(",dst=/out"));
    if (web) fs.writeFileSync(path.join(web.split("src=")[1].split(",dst=")[0], "index.html"), "<main>Verified preview</main>");
    console.log("ok 1 - baseline");
    if (frozen) for (const f of fs.readdirSync(frozen.split("src=")[1].split(",dst=")[0])) console.log("DESK-CASE " + f + "\nok 1 - assertion\n# pass 1\n# fail 0");
    return;
  }
  if (fs.existsSync(log + ".missing-dep")) {
    console.error("Error: Cannot find module 'jsdom'");
    process.exit(1);
  }
  if (fs.existsSync(log + ".distinct") || count("docker")) return console.log("ok 1 - keep\nok 2 - shown");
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
function workflow() {
  const stage = prompt.match(/DESK_V7_(\w+)/)[1];
  const scenario = fs.readFileSync(log + ".v7", "utf8"), n = count(scenario + "-" + stage);
  const platform = scenario === "preview" ? "web" : "workspace";
  const code = 'import test from "node:test"; import assert from "node:assert/strict"; import {summarize} from "./src/app.js"; test("keep", () => assert.equal(summarize(Array(310).fill({title:"x"})).length,301));';
  if (stage === "PLAN") return scenario === "clarify" && !n ? { question: "保留几条？" } :
    { goal: "调节项目条数", lowRisk: scenario!=="scope", must: scenario==="partial"?["保留 301 条","超过上限时截断"]:
      ["locator","archive","unproven"].includes(scenario)?["展开折叠菜单"]:["保留 301 条"], checklist: ["修改上限", "兼容输入"],
      edges:scenario==="scope"?[{must:1,behavior:"不足上限不填充"}]:[],
      parts: scenario === "split" ? [{ title: "改上限", reason: "delivery", items: [1], needs: [] },
        { title: "兼容输入", reason: "dependency", items: [2], needs: [1] }] : [] };
  if(stage==="SCOPE")return {edges:scenario==="scope"?[{must:1,behavior:"空列表仍为空"}]:[]};
  if(stage==="VALIDITY")return {kind:"unknown",id:"C1",reason:"证据不足"};
  if (stage === "FREEZE") {
    if(["locator","archive","unproven"].includes(scenario)) return {cases:[{
      must:1,platform,part:1,input:"点击分组",expected:"展开菜单",
      code:'import test from "node:test"; import assert from "node:assert/strict"; const group=(h,s)=>controls(side(h)).find(e=>label(e).startsWith(s)||norm(e.textContent).startsWith(s)); test("open",()=>assert.ok(group(h,"导航")));'
    }]};
    if (scenario === "recover-source" && !n) return { need: ["src/app.js:1-2"] };
    if (scenario === "repeat-source") return { need: [n ? "src/app.js:1-3" : "src/app.js:90-94"] };
    if (scenario === "quota-source") return { need: ["src/app.js:" + (50+n*10) + "-" + (54+n*10)] };
    const first = { must: 1, platform, input: "310 条", expected: "301 条", code, part: 1, issue: "I1",edges:scenario==="scope"?[1,2]:[] };
    return { cases: ["split", "partial"].includes(scenario) ?
      [first, { ...first, part: 2, must:scenario==="partial"?2:1, input: "302 条", code: code.replace("310", "302") }] : [first] };
  }
  if (stage === "DEVELOP" && scenario.startsWith("preflight-")) {
    if(n===0)return {edits:[{path:"src/app.js",old:"const keep = 300;",new:"const keep = 301;"}],
      files:[{path:"src/extra.js",content:Array.from({length:150},(_,i)=>"// note"+i).join("\n")}]};
    if(n===1)return {need:["src/extra.js:90-94"]};
    if(n===2)return {edits:[{path:"src/app.js",old:"bad anchor",new:"const shown = 81;"}]};
    if(scenario==="preflight-more")return {need:["src/extra.js:91-93"]};
    if(n!==3 || !has("bad anchor") || !has("note90") || !has("original failure") || !has("preflightError"))return {blocked:"context lost"};
    return {edits:[{path:"src/app.js",old:"const shown = 80;",new:"const shown = 81;"}]};
  }
  if (stage === "DEVELOP" && scenario === "local-build") return { edits: [{path:"ui/app.jsx",old:"const pages = ", new:"const pages = /* isolated */ "}] };
  if (stage === "DEVELOP") return { edits: [{ path: "src/app.js", old: n ? "const shown = 80;" : "const keep = 300;",
    new: n ? "const shown = 81;" : "const keep = 301;" }], note: "修改条数" };
  const issue = { must: 1, platform, action: "查看列表", actual: "显示不足", level: "P1", evidence: "缺一行" };
  if (stage === "FEEDBACK") return issue;
  if (stage === "RISK") return { rulings: [{ key: prompt.match(/"key":"([a-f0-9]{64})"/)[1], status: "defer", reason: "存在替代方式，改动会影响布局",
    limited: true, reversible: true, nonCore: true, workaround: "放大窗口", costExceedsBenefit: true }] };
  const version = prompt.match(/## version\n([a-f0-9]{64})/)?.[1];
  const bug = stage === "TEST" && ((["repair", "mixed"].includes(scenario) && !n) || scenario === "repeat");
  const results = stage === "TEST" && !(["proof", "mixed"].includes(scenario) && !n) && scenario !== "no-proof" ?
    [...new Set([...prompt.matchAll(/"id":"((?:B\d+-)?C\d+)"/g)].map(m => m[1]))].map(id => ({ id, pass: !bug, evidence: "实测" })) : [];
  if (scenario === "partial" && !n) results.splice(1);
  const findings = bug ? [issue] : stage === "TEST" && scenario === "risk" ?
    [{ ...issue, must: 0, level: "P2" }, { ...issue, action: "搜索", must: 0, level: "idea" }] : [];
  return { version, pass: !bug, results, evidence: "覆盖约定", findings };
}
const [kind, answer] = has("DESK_V7_") ? ["v7", json(workflow())]
  : has("AGENTDESK_CHAT") ? (has("AGENTDESK_LOOKUP") && has("在哪") ? ["lookup", 'AGENTDESK_LOOKUP {"files":["src/app.js"],"search":["keep"]}']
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
