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
import { assertionRanges, developerSources, repairRanges, requestedSources, selectSources } from "../src/context.mjs";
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
  const middle = testSummary(Array.from({ length: 21 }, (_, i) => "# evidence: case " + i).join("\n"));
  assert.equal(middle.split("\n").length, 21);
  assert.match(middle, /· case 10\n/);
  const long = testSummary(Array.from({ length: 24 }, (_, i) => "# evidence: case " + i + (i === 0 || i === 23 ? "" : "x".repeat(100))).join("\n"));
  assert.match(long, /^· case 0\n.*⋯.*· case 23$/s);
  assert.equal(long.split("\n").length, 13);
  assert.equal(testSummary("# evidence: fields match\n# evidence: password=something\n# arbitrary text\nok 1 - edit\n# pass 1"),
    "pass 1\n· fields match\n· [已隐去疑似敏感信息的一行]\n✓ edit");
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

test("a repair prioritizes edited spans and literal definitions without losing other requests", () => {
  const source = ["const mode = 'archived';", ...Array(100).fill("// unrelated"), "save(mode);", "return mode;"].join("\n");
  assert.deepEqual(assertionRanges(source, "+ 'archived'\n- 'unrelated'"), [[1, 1]]);
  const diff = "@@ -100,1 +102,2 @@\n+save(mode);\n+return mode;\n@@ -114 +116,0 @@";
  assert.deepEqual(repairRanges([[40, 130]], diff), [[102, 103]]);
  assert.deepEqual(repairRanges([[10, 70]], diff), [[10, 70]]);
  assert.deepEqual(repairRanges([[40, 130], [4, 5], [190, 250]], diff, new Set([39, 40])),
    [[102, 103], [42, 42], [4, 5], [190, 250]]);
});

test("a shared excerpt budget keeps requested late lines and actual code symbols", () => {
  const files = Array.from({ length: 12 }, (_, i) => ({ path: "src/file" + i + ".mjs", text: "const commonName = 1;\n".repeat(500) }));
  files[11].text += "  return target();\n// last line";
  const request = requestedSources(["src/file11.mjs:501", "file11.mjs:502", "target()"], files);
  assert.deepEqual(request.files, ["src/file11.mjs"]);
  assert.deepEqual(request.terms, ["target"]);
  const shown = selectSources(files, { terms: ["commonName"], lines: request.lines, limit: 600 });
  assert.ok(shown.reduce((n, f) => n + f.content.length, 0) <= 600);
  assert.match(shown.find((f) => f.path === "src/file11.mjs").content, /  return target\(\);\n\/\/ last line/);
  assert.ok(shown.every((f) => f.excerpt));
  const byName = selectSources(files, { terms: ["commonName", "target"], symbols: ["target"],
    anchors: new Map([["src/file0.mjs", ["const commonName"]]]), limit: 600 });
  assert.ok(byName.some((f) => f.content.includes("return target();")));
  assert.deepEqual(resolveRequestedFiles(["other/src/file11.mjs", "../src/file11.mjs"], files), []);
});

test("location hints grow the shared allowance without duplicating overlaps or starving another file", () => {
  const files = ["ui/board.jsx", "src/api.js"].map((path, i) => ({
    path, text: Array.from({ length: 1000 }, (_, j) => "const unique" + i + "_" + (j + 1) + " = 12345678;").join("\n"),
  }));
  const pick = (hints, cap) => {
    const { lines } = requestedSources(hints, files), coverage = new Map();
    const result = developerSources(files, { terms: ["unique"], lines, coverage, preferred: new Set() },
      { cap, economy: true, size: "feature", lookup: false });
    const chars = result.reduce((n, f) => n + f.content.length, 0);
    assert.ok(chars <= cap);
    return { coverage, chars, result };
  };
  const hints = ["ui/board.jsx:L613-L899,902", "api.js:60–93"];
  const full = pick(hints, 16000);
  assert.ok(full.chars > 6800);
  assert.deepEqual(pick([...hints, "board.jsx:630-850"], 16000).result, full.result);
  for (let i = 613; i <= 899; i++) assert.ok(full.coverage.get("ui/board.jsx").has(i - 1));
  assert.ok(full.coverage.get("ui/board.jsx").has(901));
  assert.ok(full.coverage.get("src/api.js").has(92));
  const small = pick(["board.jsx:613-9999999", "api.js:60-93"], 450);
  assert.ok(small.coverage.get("ui/board.jsx").has(612) && small.coverage.get("src/api.js").has(59));
  assert.equal(requestedSources(["board.jsx:0", "api.js:99-10", "missing/api.js:7"], files).lines.size, 0);
});

test("hidden changed files and partial sources cannot be overwritten as whole files", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "partial-"))), path = "app.js";
  writeFileSync(join(dir, path), "keep this");
  const replace = (shown) => writeChanges(dir, [path], shown, [{ path, content: "overwrite" }], new Set([path]), new Set(shown));
  await assert.rejects(replace([path]), ChangeRejected);
  await assert.rejects(replace([]), ChangeRejected);
  assert.equal(readFileSync(join(dir, path), "utf8"), "keep this");
});
