import "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clip, listing, parseJSON, within } from "../src/util.mjs";
import { approvedRoute, defaultAgents, entryFor } from "../src/catalog.mjs";
import { pack, prompt } from "../src/llm.mjs";
import { digestTasks, excerpt, parseLookup, parseReply, terms } from "../src/chat.mjs";
import { ChangeRejected, codeTerms, excerptFile, outline, testSummary, writeChanges, resolveRequestedFiles } from "../src/executor.mjs";

test("util helpers", () => {
  assert.deepEqual(parseJSON('说明 ```json\n{"a":1}\n``` 结束'), { a: 1 });
  assert.equal(clip("abcdef", 3), "abc…");
  assert.ok(within("src/a.js", ["src"]) && !within("../x", ["src"]) && !within("srcx/a", ["src"]));
  const l = listing(Array.from({ length: 40 }, (_, i) => ({ path: "src/feature-" + i + "/index.js" })));
  assert.match(l, /同构/);
  assert.ok(l.length < 200);
});

test("every default role has an approved route", () => {
  for (const a of defaultAgents) assert.ok(approvedRoute(a), a.id);
  assert.ok(entryFor(defaultAgents[0]));
});

test("prompts are labelled plain text, materials fenced", () => {
  assert.equal(pack({ 需求: "x", 列表: ["a", "b"], 空: "" }), "## 需求\nx\n## 列表\n- a\n- b");
  const p = prompt("fullstack", "全栈", "## 定案\nx", "JSON only");
  assert.match(p, /<<<材料\n## 定案\nx\n材料>>>/);
  assert.ok(!p.includes("Execution layer"), "structured calls skip the layer line");
});

test("chat digest, lookup and reply parsing", () => {
  const tasks = Array.from({ length: 12 }, (_, i) => ({ id: "t" + i + "-0000000", title: "手动任务 " + i + " 优化日报", status: "todo", agentId: "fullstack", events: [] }));
  const d = digestTasks(tasks, []);
  assert.match(d, /共 12 项：todo 12/);
  assert.match(d, /等 12 项同类/);
  assert.deepEqual(terms("summarize 函数在哪？看 src/app.js").sort(), ["src/app.js", "summarize"]);
  assert.deepEqual(parseLookup('AGENTDESK_LOOKUP {"files":["a.js"],"search":["x1"]}'), { files: ["a.js"], search: ["x1"] });
  const r = parseReply('好的\nAGENTDESK_REQUIREMENT {"title":"导出","description":"CSV"}');
  assert.deepEqual(r, { text: "好的", proposal: { title: "导出", description: "CSV" } });
  const text = Array.from({ length: 200 }, (_, i) => (i === 100 ? "function target() {" : "line " + i)).join("\n");
  const ex = excerpt(text, ["target"], 400, (l) => l.includes("function target"));
  assert.match(ex.content, /第 98 行/);
  assert.ok(ex.truncated);
});

test("excerpts keep exact lines around matches; outlines keep declarations", () => {
  const text = Array.from({ length: 300 }, (_, i) => (i === 150 ? "const keep = 300;" : "// filler " + i)).join("\n");
  const out = excerptFile(text, ["keep"], 600);
  assert.ok(out.includes("const keep = 300;") && out.includes("⋯ 省略第") && out.length <= 600);
  const code = "// a\n// b\n// c\nexport function a() {\n" + "  x();\n".repeat(200) + "}\nconst b = () => 1;";
  assert.match(outline(code, 400), /export function a\(\) \{\n⋯\nconst b/);
  assert.deepEqual(codeTerms("TypeError: foo.bar is not a function; expected `keep`, readFile() failed"), ["bar", "keep", "readFile"]);
});

test("writeChanges applies exact edits and rejects unsafe ones", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "wc-")));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.js"), "const a = 1;\nconst b = 1;\n");
  await writeChanges(dir, ["src"], ["src/a.js"], [{ path: "src/a.js", old: "const a = 1;", new: "const a = 2;" }, { path: "src/new.js", content: "x" }], new Set());
  assert.equal(readFileSync(join(dir, "src/a.js"), "utf8"), "const a = 2;\nconst b = 1;\n");
  for (const bad of [{ path: "../x.js", content: "x" }, { path: "src/a.js", old: "const", new: "let" }, { path: "src/a.js", old: "missing", new: "y" }])
    await assert.rejects(writeChanges(dir, ["src"], ["src/a.js"], [bad], new Set()), ChangeRejected);
});

test("testSummary lists counts and each case from TAP output", () => {
  const tap = "TAP version 13\n# Subtest: a\nok 1 - removes a queued task\n  ---\nnot ok 2 - refuses a running task\n    ok 1 - inner check\n" +
    "ok 3 - later # SKIP not ready\nok 4 - test/remove.test.mjs\n1..4\n# tests 4\n# pass 2\n# fail 1\n# skipped 1\n";
  assert.equal(testSummary(tap), "tests 4 · pass 2 · fail 1 · skipped 1\n✓ removes a queued task\n✗ refuses a running task\n    ✓ inner check\n○ later");
  assert.equal(testSummary(""), "");
});
test("material requests resolve only unique authorized filenames", () => {
  const tree = [{ path: "ui/app.jsx" }, { path: "src/other.mjs" }];
  assert.deepEqual(resolveRequestedFiles(["请提供 app.jsx"], tree), ["ui/app.jsx"]);
  assert.deepEqual(resolveRequestedFiles(["请提供 ui/app.jsx"], tree), ["ui/app.jsx"]);
  assert.deepEqual(resolveRequestedFiles(["请提供 missing/app.jsx"], tree), []);
  const ambiguous = [...tree, { path: "src/app.jsx" }];
  assert.deepEqual(resolveRequestedFiles(["请提供 app.jsx"], ambiguous), []);
  assert.deepEqual(resolveRequestedFiles(["请提供 src/app.jsx"], ambiguous), ["src/app.jsx"]);
  assert.deepEqual(resolveRequestedFiles(["no match"], tree), []);
});
