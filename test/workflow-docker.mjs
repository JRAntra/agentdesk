// Opt-in smoke check: real local Docker engine and loopback, fixture models only.
// Requires a locally available node:22-bookworm-slim image. No pull or remote delivery.
import { project, log } from "./setup.mjs";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync, cpSync, mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { applyClient } from "../src/store.mjs";
import { runWorker } from "../src/worker.mjs";
import { cleanupPreview, preparePreview } from "../src/preview.mjs";
import { testImage } from "../src/setup.mjs";
const path = project("preview"), id = randomUUID();
writeFileSync(log + ".v7", "preview");
writeFileSync(join(path, "package.json"), JSON.stringify({ name: "preview", type: "module", scripts: {
  test: "node --test test.mjs", build: "node build.mjs"
} }));
writeFileSync(join(path, "test.mjs"), 'import assert from "node:assert/strict"; import {summarize} from "./src/app.js"; assert.equal(summarize([]).length,0);');
writeFileSync(join(path, "build.mjs"), 'import {mkdirSync,writeFileSync} from "node:fs";import {summarize} from "./src/app.js";mkdirSync("dist");writeFileSync("dist/index.html","<main>"+summarize(Array(310).fill({title:"ok"})).length+"</main>");');
execFileSync("git", ["add", "build.mjs", "test.mjs", "package.json"], { cwd: path });
execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "fixture"], { cwd: path });
const projectId = (await applyClient("addProject", { name: "preview", path })).project.id;
const call = (action, payload) => applyClient(action, { projectId, ...payload }, { kick() {} });
const { project: p } = await call("saveAutomation", { confirmed: true,
  automation: { level: 3, paused: false, test: "test", paths: ["src"], files: ["src/app.js"] } });
await call("saveWorkflow", { revision: "", confirmed: true, settings: { ...p.workflow, target: "web" } });
await call("submitRequirement", { id, title: "保留 301 条", implement: true });
await runWorker(projectId, id);
const plan = await call("snapshot");
assert.equal(plan.project.governance.flows[0].v7.state, "confirm");
await call("workflowDecision", { decision: "confirm", taskId: id, expectedAt: plan.tasks[0].updatedAt, planRevision: 1 });
await runWorker(projectId, id);
const trial = await call("snapshot"), f = trial.project.governance.flows[0];
assert.equal(f.v7.state, "trial", trial.tasks[0].result);
const base = { taskId: id, candidateId: f.v7.candidate.id, expectedAt: trial.tasks[0].updatedAt };
const { url } = await call("openPreview", { ...base, platform: "web" });
const page = await (await fetch(url)).text();
assert.equal(page, "<main>301</main>");
const result = await call("updateTask", { ...base, status: "done" });
assert.equal(result.tasks[0].status, "done");
console.log("Docker baseline, frozen suite, independent rerun, build, preview and explicit acceptance passed", page);

// The special self-preview keeps the candidate API isolated from the host database.
const demo = join(path, "self");
mkdirSync(demo);
cpSync(new URL("../src", import.meta.url), join(demo, "src"), { recursive: true });
mkdirSync(join(demo, "bundle"));
for (const file of ["index.html", "app.js", "app.css"])
  cpSync(new URL("../dist/" + file, import.meta.url), join(demo, "bundle", file));
writeFileSync(join(demo, "package.json"), JSON.stringify({ name: "agentdesk-team", scripts: { build: "cp -r bundle dist" } }));
const image = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", testImage], { encoding: "utf8" }).trim();
const info = { cwd: demo, id: "d".repeat(64), feature: randomUUID(), project: projectId, image, guard() {},
  settings: { ...p.workflow, target: "web" }, signal: AbortSignal.timeout(25000) };
const candidate = await preparePreview(info);
try {
  const origin = "http://127.0.0.1:" + candidate.web.port;
  const html = await (await fetch(origin)).text();
  assert.match(html, /demo.js/);
  const res = await fetch(origin + "/api", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ action: "snapshot", payload: {} }) });
  assert.equal((await res.json()).result.project.name, "Sample");
  const w = new JSDOM(html, { url: origin, runScripts: "outside-only", pretendToBeVisual: true }).window;
  try {
    w.fetch = (path, options) => fetch(new URL(path, origin), { ...options, headers: { ...options.headers, Origin: origin } });
    for (const file of ["demo.js", "app.js"]) {
      const resp = await fetch(origin + "/" + file);
      assert.equal(resp.status, 200, file);
      w.eval(await resp.text());
    }
    for (let i = 0; i < 60 && !w.document.querySelector("button.project.selected"); i++) await wait(50);
    assert.match(w.document.querySelector("button.project.selected")?.textContent ?? "", /Sample/, w.document.body.textContent.slice(0, 300));
    assert.match(w.document.body.textContent, /模型管理/);
  } finally { w.close(); }
  console.log("AgentDesk preview bundle and API verified against the isolated sample project");
} finally {
  await cleanupPreview(info.feature, candidate);
}
