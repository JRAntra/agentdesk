import { log, project } from "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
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
