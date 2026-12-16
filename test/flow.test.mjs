import { log, project } from "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { apply } from "../src/store.mjs";
import { estimateTokens } from "../src/util.mjs";

const worker = fileURLToPath(new URL("../src/worker.mjs", import.meta.url));
const run = (projectId, id) => new Promise((r) => spawn(process.execPath, [worker, projectId, id], { stdio: "inherit", env: process.env }).on("exit", r));
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : []);

test("text and L3 requirements run end to end within a small token budget", { timeout: 120000 }, async () => {
  const dir = project("flow"), { project: p } = await apply("addProject", { path: dir, name: "Flow" }), before = calls().length;
  const text = randomUUID();
  await apply("submitRequirement", { projectId: p.id, id: text, title: "日报按成员筛选", description: "选择成员后只显示其记录。", size: "feature", implement: false }, { kick() {} });
  await run(p.id, text);
  await apply("saveAutomation", { projectId: p.id, confirmed: true, automation: { level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test" } });
  const code = randomUUID();
  await apply("submitRequirement", { projectId: p.id, id: code, title: "调整对话条数", description: "keep 改为 301，shown 改为 81。", size: "feature", implement: true }, { kick() {} });
  await run(p.id, code);
  const { tasks } = await apply("snapshot", { projectId: p.id });
  for (const id of [text, code]) assert.equal(tasks.find((t) => t.id === id).status, "review", tasks.find((t) => t.id === id).result);
  const made = calls().slice(before), kinds = made.map((c) => c.kind);
  assert.deepEqual(kinds, ["plan", "member", "member", "summary", "design", "dev", "dev", "tester", "review", "validate"], "the failing test fed one repair round");
  const tokens = made.reduce((n, c) => n + estimateTokens(c.prompt), 0);
  assert.ok(tokens < 6000, "estimated input tokens " + tokens);
  const repair = made.filter((c) => c.kind === "dev")[1].prompt;
  assert.match(repair, /重复 \d+ 行/, "repeated log lines collapse");
  assert.ok(!repair.includes("filler60"), "repairs see excerpts, not whole files");
});
test("bare material request reaches the developer", { timeout: 120000 }, async () => {
  const dir = project("material"), { project: p } = await apply("addProject", { path: dir, name: "Material" }), before = calls().length;
  await apply("saveAutomation", { projectId: p.id, confirmed: true, automation: { level: 3, paused: false, paths: ["src"], files: ["src/missing.js"], test: "test" } });
  const id = randomUUID();
  writeFileSync(log + ".material-mode", "");
  await apply("submitRequirement", { projectId: p.id, id, title: "调整对话条数", description: "shown 改为 81。", size: "feature", implement: true }, { kick() {} });
  await run(p.id, id);
  unlinkSync(log + ".material-mode");
  const { tasks } = await apply("snapshot", { projectId: p.id });
  const dev = calls().slice(before).filter((c) => c.kind === "dev");
  assert.ok(dev.length >= 2, "developer was re-dispatched after requesting material");
  assert.match(dev[1].prompt, /const shown = 80;/, "requested file content was supplied");
  assert.equal(tasks.find((t) => t.id === id).status, "review");

});

test("missing dependency image stops before model dispatch", { timeout: 120000 }, async () => {
  const oldImage = process.env.AGENT_DESK_TEST_IMAGE;
  delete process.env.AGENT_DESK_TEST_IMAGE;
  try {
    const dir = project("image-preflight"), before = calls().length;
    writeFileSync(dir + "/package.json", JSON.stringify({ scripts: { test: "node -e 0" }, devDependencies: { esbuild: "0.27.7" } }));
    execFileSync("git", ["add", "package.json"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "deps"], { cwd: dir });
    const { project: p } = await apply("addProject", { path: dir, name: "Image preflight" });
    await apply("saveAutomation", { projectId: p.id, confirmed: true, automation: { level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test" } });
    const id = randomUUID();
    await apply("submitRequirement", { projectId: p.id, id, text: "调整对话条数", title: "调整对话条数", description: "shown 改为 81。", size: "feature", implement: true }, { kick() {} });
    await run(p.id, id);
    const { tasks } = await apply("snapshot", { projectId: p.id });
    const task = tasks.find(t => t.id === id);
    assert.equal(task.status, "failed");
    assert.match(task.result, /未配置项目测试镜像/);
    assert.equal(calls().length, before);
  } finally {
    if (oldImage === undefined) delete process.env.AGENT_DESK_TEST_IMAGE; else process.env.AGENT_DESK_TEST_IMAGE = oldImage;
  }
});
test("tester sees only configured frozen baseline tests", { timeout: 120000 }, async () => {
  const dir = project("tester-source"), before = calls().length;
  writeFileSync(dir + "/src/app.test.js", "// BASELINE_COVERAGE_MARKER\n");
  writeFileSync(dir + "/src/hidden.test.js", "// UNCONFIGURED_PRIVATE_MARKER\n");
  writeFileSync(dir + "/package.json", JSON.stringify({ scripts: { test: "node src/app.test.js" } }));
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=t@localhost", "commit", "-qm", "tests"], { cwd: dir });
  const { project: p } = await apply("addProject", { path: dir, name: "Tester source" });
  await apply("saveAutomation", { projectId: p.id, confirmed: true, automation: { level: 3, paused: false, paths: ["src"], files: ["src/app.js", "src/app.test.js"], test: "test" } });
  const id = randomUUID();
  await apply("submitRequirement", { projectId: p.id, id, title: "调整对话条数", description: "shown 改为 81", size: "feature", implement: true }, { kick() {} });
  await run(p.id, id);
  const tester = calls().slice(before).find(c => c.kind === "tester");
  assert.ok(tester, "tester was called");
  assert.match(tester.prompt, /BASELINE_COVERAGE_MARKER/);
  assert.match(tester.prompt, /授权基线测试源码/);
  assert.doesNotMatch(tester.prompt, /UNCONFIGURED_PRIVATE_MARKER/);
  assert.match(tester.prompt, /Source alone does not prove execution/);
  const { tasks } = await apply("snapshot", { projectId: p.id });
  assert.equal(tasks.find(t => t.id === id).status, "review");
});
