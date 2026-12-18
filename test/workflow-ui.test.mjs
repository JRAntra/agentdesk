import { project, log, mountDesk } from "./setup.mjs";
import { test } from "node:test";
import { writeFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { applyClient } from "../src/store.mjs";
import { runWorker } from "../src/worker.mjs";

test("shared acceptance fixture mounts the built app in both bridge modes", async t => {
  for(const web of [true,false]){
    const {w,all}=await mountDesk(t,{web,desk:async()=>({projects:[],project:null,tasks:[],chat:[],codeAccess:false})});
    assert.equal(w.agentDeskWeb,web);
    assert.equal(all(".welcome").length,1);
    w.close();
  }
});

test("v7 production bundle: project settings, model page, chat proposal, confirmation, board and acceptance", async t => {
  writeFileSync(log + ".v7", "ui");
  const { project: p } = await applyClient("addProject", { path: project("workflow-ui"), name: "Workflow" });
  await applyClient("saveAutomation", { projectId: p.id, confirmed: true, automation: {
    level: 3, paused: false, paths: ["src"], files: ["src/app.js"], test: "test"
  } });
  const w = new JSDOM('<div id="root"></div>', { runScripts: "outside-only", url: "http://localhost/", pretendToBeVisual: true }).window;
  t.after(() => w.close());
  const errors = [], jobs = [];
  w.addEventListener("error", e => errors.push(e.error));
  w.HTMLElement.prototype.scrollTo = () => {};
  w.HTMLDialogElement.prototype.showModal = function() { this.open = true; };
  w.HTMLDialogElement.prototype.close = function() { this.open = false; };
  w.desk = (action, payload) => applyClient(action, payload, { kick: (p, id) => jobs.push(runWorker(p, id)) });
  let poll;
  const interval = w.setInterval;
  w.setInterval = (fn, ms) => ms === 2500 ? (poll = fn, 0) : interval(fn, ms);
  const find = selector => w.document.querySelector(selector);
  const button = text => [...w.document.querySelectorAll("button")].find(e => e.textContent.trim() === text);
  const wait = async f => {
    for (let i = 0; i < 100; i++) {
      if (errors.length) throw errors[0];
      if (f()) return;
      await delay(20);
    }
    assert.fail(String(f) + " " + w.document.body.textContent.slice(-600));
  };
  const click = async el => {
    const item = typeof el === "string" ? button(el) : el;
    assert.ok(item && !item.disabled, String(el));
    item.click();
    await delay(25);
  };
  w.eval(readFileSync(new URL("../dist/app.js", import.meta.url), "utf8"));
  await wait(() => button("模型管理"));
  await click("模型管理");
  await click(find("button.model-row"));
  await wait(() => find("dialog select[name=model]"));
  await click("保存模型设置");
  await wait(() => !find("dialog"));
  await click("项目设置");
  assert.equal(find(".feature-settings select").value, "balanced");
  await click(find(".feature-settings input[type=checkbox]"));
  await click("保存开发流程");
  await wait(() => find(".feature-settings input[type=checkbox]").checked);
  await click(find("header .primary"));
  const area = find(".chat-compose textarea");
  Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(area, "调整条数");
  area.dispatchEvent(new w.Event("input", { bubbles: true }));
  await wait(() => !find(".chat-compose button.primary").disabled);
  await click(find(".chat-compose button.primary"));
  await wait(() => jobs.length === 1);
  await jobs[0];
  await poll();
  await wait(() => find(".chat-card")?.textContent.includes("待确认方案"));
  await click(find(".chat-card"));
  await click("确认方案并开发");
  await wait(() => jobs.length === 2);
  await jobs[1];
  await poll();
  await wait(() => button("验收通过"));
  assert.match(find(".feature-detail").textContent, /T1.+通过/);
  await click("验收通过");
  await wait(() => !find("dialog"));
  const state = await applyClient("snapshot", { projectId: p.id });
  assert.equal(state.project.governance.flows[0].v7.state, "accepted");
  assert.equal(state.tasks[0].status, "done");
  assert.deepEqual(errors, []);
});

test("fixture distinguishes project captions from disclosures and opens real model controls", async t=>{
  const {project:p}=await applyClient("addProject",{path:project("fixture-caption"),name:"更多-false"});
  const h=await mountDesk(t,{desk:(a,payload)=>applyClient(a,{projectId:p.id,...payload},{kick(){},chat(){}})});
  assert.ok(h.button(p.name));
  assert.notEqual(h.disclosure("更多"),h.button(p.name));
  await h.click("模型管理");
  const row=await h.wait(()=>h.modelRows()[0]);
  await h.click(row);
  await h.wait(()=>h.all("dialog select[name=model]").length);
  await h.click("保存模型设置");
  await h.wait(()=>!h.all("dialog").length);
});
