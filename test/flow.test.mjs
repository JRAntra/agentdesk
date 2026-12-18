import { log, project } from "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { apply } from "../src/store.mjs";
import { defaultAgents } from "../src/catalog.mjs";
import { estimateTokens } from "../src/util.mjs";
import { depsHash } from "../src/setup.mjs";

const worker = fileURLToPath(new URL("../src/worker.mjs", import.meta.url));
const run = (projectId, id) => new Promise((r) => spawn(process.execPath, [worker, projectId, id], { stdio: "inherit", env: process.env }).on("exit", r));
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : []);

test("text and L3 requirements run end to end within a small token budget", { timeout: 120000 }, async (t) => {
  const dir = project("flow"), { project: p } = await apply("addProject", { path: dir, name: "Flow" }), before = calls().length;
  const text = randomUUID();
  await apply("submitRequirement", { projectId: p.id, id: text, title: "日报按成员筛选", description: "选择成员后只显示其记录。", size: "feature", implement: false }, { kick() {} });
  await run(p.id, text);
  await apply("saveAutomation", { projectId: p.id, confirmed: true, automation: { level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test" } });
  const code = randomUUID();
  await apply("submitRequirement", { workflowVersion: 3, projectId: p.id, id: code, title: "调整对话条数", description: "keep 改为 301，shown 改为 81。", size: "feature", implement: true }, { kick() {} });
  await run(p.id, code);
  const { tasks } = await apply("snapshot", { projectId: p.id });
  for (const id of [text, code]) assert.equal(tasks.find((t) => t.id === id).status, "review", tasks.find((t) => t.id === id).result);
  const made = calls().slice(before), kinds = made.map((c) => c.kind);
  assert.deepEqual(kinds, ["plan", "member", "member", "summary", "design", "dev", "dev", "tester", "review", "validate"], "the failing test fed one repair round");
  const tokens = made.reduce((n, c) => n + estimateTokens(c.prompt), 0);
  assert.ok(tokens < 6000, "estimated input tokens " + tokens);
  const codeTokens = made.slice(kinds.indexOf("design")).reduce((n, c) => n + estimateTokens(c.prompt) + estimateTokens(c.answer), 0);
  t.diagnostic("Single-file L3 estimated prompt and reply tokens: " + codeTokens);
  assert.ok(codeTokens < 3746, "single-file replay exceeded the pre-change cost");
  const repair = made.filter((c) => c.kind === "dev")[1].prompt;
  assert.match(repair, /重复 \d+ 行/, "repeated log lines collapse");
  assert.ok(!repair.includes("filler60"), "repairs see excerpts, not whole files");
});
test("bare material request reaches the developer", { timeout: 120000 }, async () => {
  const dir = project("material"), { project: p } = await apply("addProject", { path: dir, name: "Material" }), before = calls().length;
  await apply("saveAutomation", { projectId: p.id, confirmed: true, automation: { level: 3, paused: false, paths: ["src"], files: ["src/missing.js"], test: "test" } });
  const id = randomUUID();
  writeFileSync(log + ".material-mode", "");
  await apply("submitRequirement", { workflowVersion: 3, projectId: p.id, id, title: "调整对话条数", description: "shown 改为 81。", size: "feature", implement: true }, { kick() {} });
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
    await apply("submitRequirement", { workflowVersion: 3, projectId: p.id, id, text: "调整对话条数", title: "调整对话条数", description: "shown 改为 81。", size: "feature", implement: true }, { kick() {} });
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
test("stale image selection follows the committed lock and rejects missing or mismatched images before dispatch", async () => {
  const dir = project("stale-image");
  const manifest = JSON.stringify({ scripts: { test: "node -e 0" }, devDependencies: { jsdom: "26.1.0" } });
  const lock = '{"lockfileVersion":3}\n', hash = depsHash(manifest, "package-lock.json", lock);
  writeFileSync(dir + "/package.json", manifest);
  writeFileSync(dir + "/package-lock.json", lock);
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "lock"], { cwd: dir });
  writeFileSync(dir + "/package-lock.json", "uncommitted");
  const { project: p } = await apply("addProject", { path: dir, name: "Image" });
  const prefix = "agentdesk-test/" + p.id + ":";
  await apply("saveAutomation", { projectId: p.id, confirmed: true, automation: {
    level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test", image: prefix + "aaaaaaaaaaaa" } });
  for (const label of ["", "aaaaaaaaaaaa", hash]) {
    writeFileSync(log + ".label", label);
    const id = randomUUID(), before = calls().length;
    await apply("submitRequirement", { workflowVersion: 3, projectId: p.id, id, title: "调整常量", implement: true }, { kick() {} });
    await run(p.id, id);
    const { tasks } = await apply("snapshot", { projectId: p.id });
    const task = tasks.find(t => t.id === id);
    assert.equal(readFileSync(log + ".inspect", "utf8").trim().split("\n").at(-1), prefix + hash);
    if (label === hash) assert.equal(task.status, "review", task.result);
    else {
      assert.equal(task.status, "failed");
      assert.ok(task.result.includes(prefix + hash));
      assert.equal(calls().length, before);
    }
  }
  const id = randomUUID(), before = calls().length;
  writeFileSync(log + ".missing-dep", "");
  try {
    await apply("submitRequirement", { workflowVersion: 3, projectId: p.id, id, title: "缺少测试依赖", implement: true }, { kick() {} });
    await run(p.id, id);
  } finally { unlinkSync(log + ".missing-dep"); }
  const snapshot = await apply("snapshot", { projectId: p.id });
  assert.match(snapshot.tasks.find(t => t.id === id).result, /缺少已声明依赖 jsdom/);
  assert.equal(snapshot.project.governance.flows.find(f => f.id === id).repairs, 0);
  assert.deepEqual(calls().slice(before).map(c => c.kind), ["design", "dev"]);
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
  await apply("submitRequirement", { workflowVersion: 3, projectId: p.id, id, title: "调整对话条数", description: "shown 改为 81", size: "feature", implement: true }, { kick() {} });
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

test("TL alone can answer text requests, one member needs no summary, code still requires independent review", async () => {
  const { project: { id: projectId } } = await apply("addProject", { name: "Lean", path: project("lean"), template: "empty" });
  const add = (id) => apply("saveAgent", { projectId, agent: defaultAgents.find((a) => a.id === id), syncDispatch: true, expectedRoute: null });
  async function submit(expected, result, economy = true) {
    const id = randomUUID(), before = calls().length;
    await apply("submitRequirement", { projectId, id, title: "成员筛选方案" }, { kick() {} });
    await run(projectId, id);
    const snapshot = await apply("snapshot", { projectId }), task = snapshot.tasks.find((t) => t.id === id);
    assert.equal(task.status, "review", task.result);
    assert.match(task.result, result);
    assert.deepEqual(calls().slice(before).map((c) => c.kind), expected);
    const plan = calls()[before];
    assert.equal(plan.cli, "codex");
    assert.ok(plan.readOnly);
    if (economy) assert.match(plan.compact, /No tools, delegation, filesystem or network/);
    else assert.equal(plan.compact, undefined);
    assert.equal(snapshot.project.governance.flows.find((f) => f.id === id).calls, expected.length);
  }
  await add("tl");
  await submit(["plan"], /方案与验收条件/);
  await add("fullstack");
  await submit(["plan", "member"], /增加成员筛选/);
  await apply("saveGovernance", { projectId, config: { economy: 0 } });
  await submit(["plan", "member", "summary"], /已完成方案/, false);
  await apply("saveAutomation", { projectId, confirmed: true, automation: { level: 2, paused: false, paths: ["src"], files: ["src/app.js"] } });
  await assert.rejects(apply("submitRequirement", { workflowVersion: 3, projectId, id: randomUUID(), title: "修改代码", implement: true }, { kick() {} }), /独立审查/);
});

test("the initial description can request a whole span and a later subset does not trigger a paid lookup", async () => {
  const { project: { id: projectId } } = await apply("addProject", { name: "Span", path: project("span") });
  await apply("saveAutomation", { projectId, confirmed: true, automation: { level: 2, paused: false, paths: ["src"], files: ["src/missing.js"] } });
  const before = calls().length, id = randomUUID();
  writeFileSync(log + ".repeat", "");
  try {
    await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "核对常量", description: "src/app.js:1-124", implement: true, size: "ui" }, { kick() {} });
    await run(projectId, id);
  } finally {
    unlinkSync(log + ".repeat");
  }
  const made = calls().slice(before);
  assert.deepEqual(made.map(c => c.kind), ["design", "dev"]);
  assert.match(made[1].prompt, /export const filler119 = 119/);
  const { tasks } = await apply("snapshot", { projectId });
  assert.match(tasks.find(t => t.id === id).result, /补充材料与上一轮相同/);
});

test("skip a paid lookup when it would consume the final review slot", async () => {
  const { project: { id: projectId } } = await apply("addProject", { name: "Limited", path: project("limited") });
  await apply("saveAutomation", { projectId, confirmed: true, automation: { level: 2, paused: false, paths: ["src"], files: ["src/app.js"] } });
  await apply("saveGovernance", { projectId, config: { maxCalls: 4 } });
  const before = calls().length, id = randomUUID();
  writeFileSync(log + ".repeat", "");
  try {
    await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "查阅常量", implement: true, size: "ui" }, { kick() {} });
    await run(projectId, id);
  } finally {
    unlinkSync(log + ".repeat");
  }
  assert.deepEqual(calls().slice(before).map(c => c.kind), ["design", "dev"]);
  const { tasks } = await apply("snapshot", { projectId });
  assert.match(tasks.find(t => t.id === id).result, /剩余模型调用次数不足/);
});

test("three distinct lookups retain the read-only test harness and reach all gates", async () => {
  const path = project("distinct");
  ["FIRST_FILE", "SECOND_FILE", "THIRD_FILE"].forEach((tag, i) => writeFileSync(path + "/src/part" + i + ".js", "// " + tag));
  writeFileSync(path + "/src/base.test.js", "// TEST_HELPER\ntest('original', () => {});");
  execFileSync("git", ["add", "."], { cwd: path });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "files"], { cwd: path });
  const { project: p } = await apply("addProject", { path, name: "Distinct" });
  const files = ["src/app.js", "src/base.test.js"];
  const paths = [...files, "src/part0.js", "src/part1.js", "src/part2.js", "src/new.test.js"];
  await apply("saveAutomation", { projectId: p.id, confirmed: true, automation: { level: 3, paused: false, paths, files, test: "test" } });
  const id = randomUUID(), before = calls().length;
  writeFileSync(log + ".distinct", "");
  try {
    await apply("submitRequirement", { workflowVersion: 3, projectId: p.id, id, title: "调整常量", implement: true }, { kick() {} });
    await run(p.id, id);
  } finally { unlinkSync(log + ".distinct"); }
  const made = calls().slice(before);
  assert.deepEqual(made.map(c => c.kind), ["design", "dev", "dev", "dev", "dev", "tester", "review", "validate"]);
  const last = made[4].prompt;
  for (const tag of ["TEST_HELPER", "FIRST_FILE", "SECOND_FILE", "THIRD_FILE", "只读：src/base.test.js", "新增回归用例可用路径：src/new.test.js"])
    assert.ok(last.includes(tag), tag);
});

test("repeated lookups with identical source stop before another paid call or repair", async () => {
  const { project: { id: projectId } } = await apply("addProject", { name: "Repeat", path: project("repeat") });
  await apply("saveAutomation", { projectId, confirmed: true, automation: { level: 2, paused: false, paths: ["src"], files: ["src/app.js"] } });
  const before = calls().length, id = randomUUID();
  writeFileSync(log + ".repeat", "");
  try {
    await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "重复查阅", implement: true, size: "ui" }, { kick() {} });
    await run(projectId, id);
  } finally {
    unlinkSync(log + ".repeat");
  }
  const { tasks, project: p } = await apply("snapshot", { projectId });
  assert.match(tasks.find((t) => t.id === id).result, /补充材料与上一轮相同/);
  const made = calls().slice(before);
  assert.deepEqual(made.map((c) => c.kind), ["design", "dev", "dev"]);
  assert.match(made[1].prompt, /省略第/);
  assert.doesNotMatch(made[2].prompt, /省略第/);
  assert.equal(p.governance.flows[0].repairs, 0);
});

test("L2 does not spend another review on an unchanged repair or claim tests ran", async () => {
  const { project: { id: projectId } } = await apply("addProject", { name: "Repair", path: project("repair") });
  await apply("saveAutomation", { projectId, confirmed: true, automation: { level: 2, paused: false, paths: ["src"], files: ["src/app.js"] } });
  const before = calls().length, id = randomUUID();
  writeFileSync(log + ".no-change", "");
  try {
    await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "keep 为 302", implement: true, size: "bug" }, { kick() {} });
    await run(projectId, id);
  } finally {
    unlinkSync(log + ".no-change");
  }
  const { tasks } = await apply("snapshot", { projectId }), task = tasks.find((t) => t.id === id), made = calls().slice(before);
  assert.equal(task.status, "review", task.result);
  assert.deepEqual(made.map((c) => c.kind), ["design", "dev", "review", "dev", "dev", "review", "validate"]);
  assert.match(made[4].prompt, /本轮没有改变代码.*keep 应为 302/s);
  assert.match(made[5].prompt, /\+const keep = 302;/);
  assert.match(made[6].prompt, /未运行测试/);
});

test("worker resumes only the missing verdict and recovers verified child deliveries", async () => {
  const { project: { id: projectId } } = await apply("addProject", { name: "Recovery", path: project("recovery") });
  const id = randomUUID(), before = calls().length, marker = log + ".interrupt-validation";
  await apply("saveAutomation", { projectId, confirmed: true, automation: {
    level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test" } });
  await apply("submitRequirement", { workflowVersion: 3, projectId, id, title: "调整 shown 上限", implement: true }, { kick() {} });
  writeFileSync(marker, "");
  try { await run(projectId, id); } finally { unlinkSync(marker); }
  const first = (await apply("snapshot", { projectId })).tasks.find(t => t.id === id);
  assert.equal(first.status, "failed");
  assert.equal(first.children.length, 3);
  await apply("retryRequirement", { projectId, taskId: id, expectedAt: first.updatedAt }, { kick() {} });
  await run(projectId, id);
  const { tasks } = await apply("snapshot", { projectId }), parent = tasks.find(t => t.id === id);
  assert.equal(parent.status, "review", parent.result);
  assert.deepEqual(parent.children, first.children);
  for (const child of parent.children) assert.equal(tasks.find(t => t.id === child).status, "review");
  assert.deepEqual(calls().slice(before).map(c => c.kind), ["design", "dev", "tester", "review", "validate", "validate"]);
});
