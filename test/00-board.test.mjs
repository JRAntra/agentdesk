// Acceptance fixture for AgentDesk. Load the actual production bundle and use an isolated store.
import { project } from "../test/setup.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { apply } from "../src/store.mjs";
import { publish } from "../src/bridge.mjs";
import { connect } from "../src/db.mjs";
const { JSDOM } = createRequire(import.meta.url)("jsdom");
const path = project("board");
const { project: { id: projectId } } = await apply("addProject", { path, name: "Board" });
const action = (name, payload) => apply(name, { projectId, ...payload });
const snapshot = async () => Object.fromEntries((await action("snapshot")).tasks.map(t => [t.title, t]));
for (const [title, agentId] of [["Alpha","tl"], ["Beta","fullstack"], ["Gamma","review"]]) {
  await action("addTask", { title, agentId, description: title + " content" });
}
const { Alpha: a, Beta: b } = await snapshot();
await action("updateTask", { taskId: b.id, status: "blocked", expectedAt: b.updatedAt });
const calls = [], errors = [];
let w, hold, rejectId, poll, deferRead;
const writes = [];
after(() => w?.close());
const all = s => Array.from(w.document.querySelectorAll(s));
const find = s => w.document.querySelector(s);
const button = text => all("button").find(e => e.textContent.trim() === text);
const row = title => all(".list .task-line").find(e => e.textContent.includes(title));
const box = title => row(title)?.querySelector("input[type=checkbox]");
const count = () => all(".list .task-line input:checked").length;
const text = () => w.document.body.textContent;
const field = name => find('dialog select[name="' + name + '"]');
const submit = () => find("dialog footer button.primary");
async function wait(fn) {
  for (let n = 0; n < 150; n++) {
    if (errors.length) throw errors[0];
    if (fn()) return;
    await delay(10);
  }
  assert.fail("Timed out: " + fn + " · " + text().slice(-380));
}
async function click(e) {
  if (typeof e === "string") e = button(e);
  assert.ok(e && !e.disabled, "missing or disabled control");
  e.click();
  await delay(15);
}
async function set(el, value) {
  assert.ok(el && !el.disabled);
  el.value = value;
  assert.equal(el.value, value);
  el.dispatchEvent(new w.Event("change", { bubbles: true }));
  await delay(10);
}
async function mount() {
  w?.close();
  w = new JSDOM('<div id="root"></div>', { runScripts: "outside-only", url: "http://localhost/" }).window;
  w.HTMLElement.prototype.scrollTo = () => {};
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const interval = w.setInterval.bind(w);
  w.setInterval = (cb, ms) => {
    if (ms !== 2500) return interval(cb, ms);
    poll = cb;
    return 0;
  };
  Object.defineProperty(w.document, "hidden", { value: false });
  w.addEventListener("error", e => errors.push(e.error));
  w.desk = async (method, payload) => {
    if (method === "snapshot" && deferRead) {
      const pause = deferRead;
      deferRead = null;
      const old = await apply(method, payload);
      await pause;
      return old;
    }
    if (method === "updateTask") {
      writes.push(payload);
      calls.push(payload.taskId);
      if (hold) await hold;
      if (rejectId && payload.taskId === rejectId) throw Error("保存冲突");
    }
    return apply(method, payload);
  };
  w.eval(readFileSync(new URL("../dist/app.js", import.meta.url), "utf8"));
  await wait(() => button("任务看板"));
  await click("任务看板");
  await wait(() => row("Alpha"));
}
async function pair() {
  await click(box("Alpha"));
  await click(box("Beta"));
  await click("批量编辑");
}
function checkUpdates(ctx, before, updates, patch) {
  assert.equal(updates.length, 2);
  for (const t of [before.Alpha, before.Beta]) {
    const update = updates.find(x => x.taskId === t.id);
    assert.equal(update.projectId, projectId);
    assert.equal(update.expectedAt, t.updatedAt);
    assert.equal(update.status, patch.status ?? t.status);
    assert.equal(update.agentId ?? t.agentId, patch.agentId ?? t.agentId);
    assert.equal(update.priority, patch.priority);
    ctx.diagnostic("evidence: " + t.title + " updateTask expectedAt=打开版本 status=" + update.status +
      " agentId=" + (update.agentId ?? t.agentId) + " priority=" + (update.priority || "清空"));
  }
}
test("1 勾选与取消互不影响且不打开详情，单条详情和移除确认仍可用", async () => {
  await mount();
  assert.ok(box("Alpha"), "missing task checkbox");
  await click(box("Alpha")); await click(box("Beta")); await click(box("Alpha"));
  assert.ok(!find("dialog") && box("Beta").checked && count() === 1);
  await click(box("Beta"));
  await click(row("Alpha").querySelector(".row"));
  assert.match(find("dialog").textContent, /任务详情/);
  await click("取消");
  await click(row("Gamma").querySelector(".task-remove"));
  assert.match(find("dialog").textContent, /移除任务/);
  await click("取消");
});
test("2 全选限当前筛选，显示选中数，隐藏后不再选中，取消全选", async () => {
  const filter = find('.filters select[aria-label="状态"]');
  await set(filter, "todo"); await click("全选当前结果");
  assert.equal(count(), 2); assert.match(text(), /已选\s*2/);
  await set(filter, ""); assert.equal(count(), 2); assert.ok(!box("Beta").checked);
  await set(filter, "blocked"); await set(filter, ""); assert.equal(count(), 0);
  await click("全选当前结果"); assert.equal(count(), 3);
  await click("取消全选"); assert.equal(count(), 0);
});
test("3–5 无选择不可批改，默认全部不变，未指定字段禁提交，取消零写入", async () => {
  assert.ok(!button("批量编辑") || button("批量编辑").disabled);
  const before = await snapshot();
  await pair();
  for (const key of ["priority","status","agentId"]) assert.match(field(key).selectedOptions[0].textContent, /不变|不修改/);
  assert.ok(submit().disabled);
  await set(field("priority"), "P0"); assert.ok(!submit().disabled);
  await click("取消");
  assert.deepEqual(await snapshot(), before); assert.equal(calls.length, 0);
  await mount();
});
test("6、8 仅改优先级逐项发送原 status 和各自 expectedAt，标题内容负责人状态及未选项不变，连点一次、刷新清选重载持久化", async ctx => {
  const before = await snapshot();
  await pair(); await set(field("priority"), "P1");
  let release;
  hold = new Promise(r => { release = r; });
  const save = submit();
  save.click(); save.click();
  await delay(20);
  release(); hold = null;
  await wait(() => !find("dialog") && count() === 0);
  assert.deepEqual(calls.slice().sort(), [a.id,b.id].sort());
  checkUpdates(ctx, before, writes, { priority:"P1" });
  await mount();
  const now = await snapshot();
  for (const title of ["Alpha","Beta"]) {
    assert.equal(now[title].priority, "P1");
    for (const k of ["id","agentId","status","description","title"]) assert.equal(now[title][k], before[title][k]);
    await click(row(title).querySelector(".row")); assert.equal(field("priority").value, "P1"); await click("取消");
  }
  assert.deepEqual(now.Gamma, before.Gamma);
});
test("4、7 单条与批量逐项对照负责人、状态、优先级选项，P0–P3 可设置和清空，多字段逐项发送新 status 和原 expectedAt 并持久化", async ctx => {
  await click(row("Alpha").querySelector(".row"));
  const values = el => Array.from(el.options, o => o.value).sort();
  const single = Object.fromEntries(["priority","agentId","status"].map(k => [k,values(field(k))]));
  assert.deepEqual(single.priority, ["","P0","P1","P2","P3"]);
  await set(field("priority"), ""); await click(submit());
  await wait(() => !find("dialog")); assert.ok(!(await snapshot()).Alpha.priority);
  await click(row("Alpha").querySelector(".row")); await set(field("priority"), "P2"); await click(submit());
  await wait(() => !find("dialog")); assert.equal((await snapshot()).Alpha.priority, "P2");
  const before = await snapshot(), start = writes.length;
  await pair();
  for (const k of Object.keys(single)) assert.deepEqual(values(field(k)).filter(x => x !== field(k).value), single[k]);
  ctx.diagnostic("evidence: 批量去除不变后逐值等于单条 agentId(" + single.agentId.length + ") status(" +
    single.status.join(",") + ") priority(清空,P0,P1,P2,P3)");
  await set(field("priority"), ""); await set(field("status"), "review"); await set(field("agentId"), "review");
  await click(submit()); await wait(() => !find("dialog") && !count());
  checkUpdates(ctx, before, writes.slice(start), { status:"review", agentId:"review", priority:"" });
  await mount();
  const saved = await snapshot();
  for (const t of [saved.Alpha,saved.Beta]) {
    assert.ok(!t.priority); assert.equal(t.status,"review"); assert.equal(t.agentId,"review");
  }
});
test("7 非法优先级、负责人、状态、过期写入和执行中的自动任务均被拒绝", async () => {
  const id = randomUUID(), at = new Date().toISOString();
  publish(path, { id, at, agentId:"tl", title:"Auto", status:"running", message:"run" }, { kind:"requirement" });
  const before = await snapshot();
  for (const input of [{ priority:"P9" }, {agentId:"nobody"}, {status:"invalid"}, {expectedAt:a.updatedAt},
    {taskId:id, expectedAt:at, priority:"P1",status:"done"}])
    await assert.rejects(action("updateTask",{taskId:a.id,expectedAt:before.Alpha.updatedAt,status:"review",...input}));
  assert.deepEqual(await snapshot(), before);
  await mount();
  assert.ok(!box("Auto") || box("Auto").disabled);
});
test("9 部分失败时刷新关闭弹窗，持续展示成功数、失败数与原因，只保留并重新确认重试失败项", async () => {
  calls.length = 0;
  rejectId = b.id;
  await pair(); await set(field("priority"), "P3"); await click(submit());
  await wait(() => text().includes("保存冲突"));
  assert.ok(!find("dialog"));
  await poll(); await delay(30);
  assert.match(text(), /保存冲突/);
  assert.match(text(), /成功\s*1|1\s*项?成功/); assert.match(text(), /失败\s*1|1\s*项?失败/);
  assert.equal(count(),1); assert.ok(box("Beta").checked);
  assert.equal((await snapshot()).Alpha.priority, "P3"); assert.ok(!(await snapshot()).Beta.priority);
  rejectId = null;
  if (!find("dialog")) await click("批量编辑");
  await set(field("priority"), "P3"); await click(submit());
  await wait(() => !find("dialog") && !count());
  assert.equal((await snapshot()).Beta.priority,"P3");
  assert.deepEqual(calls.slice(0,2).sort(),[a.id,b.id].sort()); assert.deepEqual(calls.slice(2),[b.id]);
  assert.deepEqual(errors,[]);
});
test("切换项目清空选择，执行中任务、自动需求和子任务均不可选，不能借批量验收", async () => {
  const auto = (await snapshot()).Auto;
  const id = randomUUID(), at = new Date().toISOString();
  publish(path, { id, at, agentId:"tl", title:"Child", status:"review", message:"pending" }, { kind:"subtask", parentId:auto.id });
  await assert.rejects(action("updateTask",{ taskId:id, expectedAt:at, status:"done", priority:"P0" }));
  const gamma = (await snapshot()).Gamma;
  await action("updateTask", { taskId:gamma.id, expectedAt:gamma.updatedAt, status:"running" });
  await apply("addProject", { name:"Other", path:project("second") });
  await mount();
  for (const title of ["Auto","Child","Gamma"]) {
    assert.ok(row(title)); assert.ok(!box(title) || box(title).disabled);
  }
  await click("全选当前结果"); assert.equal(count(), 2);
  await click("Other"); await wait(() => find(".nav.project.selected")?.textContent === "Other");
  await click("Board"); await click("任务看板"); await wait(() => box("Alpha"));
  assert.equal(count(), 0);
  await action("updateTask", { taskId:gamma.id, status:"todo" });
});
test("本机 SQLite 和共享工单旧记录均兼容，省略 priority 保留值，显式清空可持久化", async () => {
  const { project: local } = await apply("addProject", {name:"Local", path:project("local")});
  connect().prepare("delete from projectLinks where project=?").run(local.id);
  for (const pid of [projectId,local.id]) {
    const send = (method, body) => apply(method,{ projectId:pid,...body });
    const read = async () => (await send("snapshot")).tasks.find(t => t.title === "Legacy");
    await send("addTask",{title:"Legacy",agentId:"tl"});
    const old = await read();
    assert.equal(!!old.shared,pid === projectId);
    assert.ok(!old.priority);
    const edit = async patch => send("updateTask",{taskId:old.id,status:"todo",expectedAt:(await read()).updatedAt,...patch});
    await edit({priority:"P0"}); await edit({agentId:"review"});
    assert.equal((await read()).priority,"P0");
    await edit({priority:""}); await edit({status:"blocked"});
    assert.ok(!(await read()).priority);
    if (pid === projectId) {
      publish(path,{ id:old.id, agentId:"review", status:"todo", title:"Legacy", message:"priority",
        at:new Date(Date.parse((await read()).updatedAt)+10).toISOString(), priority:"P2" });
      publish(path,{ id:old.id, agentId:"review", status:"blocked", title:"Legacy", message:"no priority",
        at:new Date(Date.parse((await read()).updatedAt)+10).toISOString() });
      assert.equal((await read()).priority,"P2");
    }
  }
});
test("弹窗逐条锁定 expectedAt，真实并发拒绝过期项，旧轮询迟到不回滚，重新确认仅重试冲突项", async () => {
  await mount(); await pair();
  await set(field("status"),"done");
  const before = await snapshot();
  let release;
  deferRead = new Promise(r => { release = r; });
  poll();
  await wait(() => !deferRead);
  await action("updateTask", { taskId:b.id, expectedAt:before.Beta.updatedAt, status:"blocked", agentId:"tl" });
  const current = (await snapshot()).Beta;
  writes.length = 0;
  await click(submit());
  await wait(() => /失败\s*1|1\s*项?失败/.test(text()) && count() === 1);
  release(); await delay(40);
  assert.equal(writes.length,2);
  for (const t of [before.Alpha,before.Beta]) assert.equal(writes.find(x=>x.taskId===t.id)?.expectedAt,t.updatedAt);
  assert.match(row("Alpha").textContent,/已完成/); assert.match(row("Beta").textContent,/受阻/);
  assert.deepEqual((await snapshot()).Beta,current);
  assert.ok(box("Beta").checked);
  if (find("dialog")) await click("取消");
  await click("批量编辑"); await set(field("priority"),"P0"); await click(submit());
  await wait(() => !find("dialog") && count() === 0);
  assert.deepEqual(writes.slice(2).map(x=>x.taskId),[b.id]);
  assert.equal(writes[2].expectedAt,current.updatedAt);
  const result = (await snapshot()).Beta;
  assert.equal(result.priority,"P0"); assert.equal(result.agentId,"tl"); assert.equal(result.status,"blocked");
});
test("三项中成功一项、删除一项、临时失败一项，重试只写仍可编辑的失败项", async () => {
  await mount(); await click(box("Gamma")); await pair();
  await set(field("priority"),"P1");
  const gamma = (await snapshot()).Gamma;
  await apply("removeTask",{project:projectId,id:gamma.id});
  writes.length = 0; rejectId=b.id;
  await click(submit()); await wait(() => text().includes("保存冲突"));
  assert.match(text(), /失败\s*2|2\s*项?失败/);
  const attempts = writes.length;
  assert.equal(count(),1); assert.ok(box("Beta").checked);
  rejectId=null;
  if (find("dialog")) await click("取消");
  await click("批量编辑"); await set(field("priority"),"P1"); await click(submit());
  await wait(() => !find("dialog") && !count());
  assert.deepEqual(writes.slice(attempts).map(x=>x.taskId),[b.id]);
  assert.equal((await snapshot()).Beta.priority,"P1");
  assert.deepEqual(errors,[]);
});
test("批量仍走单条权限校验，负责人在提交前失效则两项均拒绝且记录没有变化", async () => {
  await mount(); await pair(); await set(field("agentId"),"tester");
  const before = await snapshot(), start = writes.length;
  const db = connect();
  const agents = db.prepare("select agents from projects where id=?").get(projectId).agents;
  const save = db.prepare("update projects set agents=? where id=?");
  try {
    save.run(JSON.stringify(JSON.parse(agents).filter(x=>x.id !== "tester")), projectId);
    await click(submit());
    await wait(() => text().includes("成员不存在") && !find("dialog"));
    assert.match(text(), /失败\s*2/);
    assert.equal(writes.length-start,2);
    assert.deepEqual(await snapshot(),before);
  } finally {
    save.run(agents,projectId);
  }
});
test("批量保存后刷新返回另一项目，关闭旧弹窗并清选，另一项目零写入", async ctx => {
  await mount(); await pair(); await set(field("priority"),"P2");
  const other = (await action("snapshot")).projects.find(p => p.name === "Other");
  const readOther = () => apply("snapshot", { projectId:other.id });
  const before = await readOther(), send = w.desk, start = writes.length;
  let switched = false;
  w.desk = async (method, payload) => {
    if (method === "snapshot" && writes.length === start+2 && !switched) {
      switched = true;
      return readOther();
    }
    return send(method,payload);
  };
  await click(submit());
  await wait(() => switched && !find("dialog") && !count());
  assert.deepEqual(writes.slice(start).map(x=>x.projectId),[projectId,projectId]);
  assert.deepEqual((await readOther()).tasks,before.tasks);
  if (find(".nav.project.selected")?.textContent === "Other") await click("Board");
  await click("任务看板"); await wait(() => row("Alpha"));
  assert.equal(count(),0); assert.ok(!find("dialog"));
  assert.deepEqual(errors,[]);
  ctx.diagnostic("evidence: 快照换项目，旧弹窗关闭、清选，两个 updateTask 仅发给原项目，新项目零写入");
});
test("冲突且保存后快照失败时阻止旧版重试，恢复轮询仅重选可编辑失败项，最新版本重试成功", async ctx => {
  await mount(); await pair(); await set(field("priority"),"P1");
  const old = (await snapshot()).Beta;
  await action("updateTask",{taskId:b.id,status:"failed",expectedAt:old.updatedAt,agentId:"tester"});
  const current = (await snapshot()).Beta, send = w.desk, start = writes.length;
  let offline = true, failures = 0;
  w.desk = async (method, payload) => {
    if (offline && method === "snapshot" && writes.length === start+2) {
      failures++;
      throw Error("刷新暂不可用");
    }
    return send(method,payload);
  };
  await click(submit());
  await wait(() => failures > 0 && !find("dialog"));
  assert.match(text(), /失败\s*1/);
  assert.match(text(), /刷新暂不可用|刷新失败|同步失败/);
  button("批量编辑")?.click(); await delay(30);
  assert.ok(!find("dialog"));
  assert.equal(writes.length,start+2);
  offline = false; await poll();
  await wait(() => count() === 1 && box("Beta").checked && !button("批量编辑").disabled);
  await click("批量编辑"); await set(field("priority"),"P1"); await click(submit());
  await wait(() => !find("dialog") && count() === 0);
  assert.deepEqual(writes.slice(start+2).map(x=>x.taskId),[b.id]);
  assert.equal(writes.at(-1).expectedAt,current.updatedAt);
  const saved = (await snapshot()).Beta;
  assert.equal(saved.priority,"P1"); assert.equal(saved.status,"failed"); assert.equal(saved.agentId,"tester");
  assert.deepEqual(errors,[]);
  ctx.diagnostic("evidence: 版本冲突且 snapshot 报错时阻止重试，轮询恢复后仅 Beta 用新版本重试成功");
});
test("同一工单本机与共享事件双向交错，按时间取最近显式优先级，清空后仅改状态，列表和详情重载仍为空", async ctx => {
  for (const sharedFirst of [true,false]) {
    const id = randomUUID(), title = sharedFirst ? "SharedFirst" : "LocalFirst";
    let at = Date.now();
    const append = (shared, patch) => {
      const event = { id, title, at:new Date(++at).toISOString(), agentId:"tl", source:"manual", kind:"manual",
        status:"todo", message:"change", ...patch };
      if (shared) publish(path,event);
      else connect().prepare("insert into changes values(?,?,?)").run(projectId,id,JSON.stringify(event));
    };
    append(sharedFirst,{priority:"P1"});
    append(!sharedFirst,{status:"blocked"});
    assert.equal((await snapshot())[title].priority,"P1");
    append(!sharedFirst,{priority:""});
    append(sharedFirst,{status:"review"});
    const task = (await snapshot())[title];
    assert.equal(task.priority,""); assert.equal(task.status,"review");
    await mount(); await click(row(title).querySelector(".row"));
    assert.equal(field("priority").value,""); await click("取消");
    append(sharedFirst,{priority:"P2"});
    append(!sharedFirst,{status:"done"});
    assert.equal((await snapshot())[title].priority,"P2");
  }
  ctx.diagnostic("evidence: 本机和共享双向交错 P1→省略→清空→省略→P2→省略，列表及重载详情清空验证通过");
});
test("历史负责人退出项目后单选、同负责人多选与单条选项一致，混选仅可分配现任成员且原值可保留", async ctx => {
  const db = connect();
  const agents = db.prepare("select agents from projects where id=?").get(projectId).agents;
  const save = db.prepare("update projects set agents=? where id=?");
  const options = () => Array.from(field("agentId").options, opt=>opt.value).filter(Boolean).sort();
  const active = JSON.parse(agents).filter(a=>a.id !== "architect");
  for (const title of ["FormerA","FormerB"]) await action("addTask",{title,agentId:"architect"});
  try {
    save.run(JSON.stringify(active),projectId);
    await mount(); await click(row("FormerA").querySelector(".row"));
    const single = options();
    assert.ok(single.includes("architect"));
    await click("取消");
    for (const title of ["FormerA","FormerB"]) {
      await click(box(title)); await click("批量编辑");
      assert.deepEqual(options(),single);
      await click("取消");
    }
    await click(box("Alpha")); await click("批量编辑");
    assert.deepEqual(options(),active.map(a=>a.id).sort());
    await set(field("priority"),"P2"); await click(submit()); await wait(() => !find("dialog") && !count());
    const result = await snapshot();
    for (const t of [result.FormerA,result.FormerB]) {
      assert.equal(t.agentId,"architect"); assert.equal(t.priority,"P2");
    }
    assert.notEqual(result.Alpha.agentId,"architect");
    await assert.rejects(action("updateTask",{taskId:a.id,expectedAt:result.Alpha.updatedAt,status:"todo",agentId:"architect"}));
    ctx.diagnostic("evidence: 离职负责人单选与同负责人多选逐项等于单条；混选只列在职，保留各自原值，越权改派被拒");
  } finally {
    save.run(agents,projectId);
  }
});
test("同 ID 同时间戳的本机记录与共享记录只计一次，共享显式清空优先，省略不覆盖", async ctx => {
  const db = connect();
  for (const [title, patch, expected] of [["SameClear",{priority:""},""],["SameKeep",{},"P1"],["SameSet",{priority:"P3"},"P3"]]) {
    const id = randomUUID(), at = new Date().toISOString();
    const event = { id, title, at, agentId:"tl", source:"manual", kind:"manual", status:"todo", message:"same tick" };
    const local = {...event, priority:"P1"};
    db.prepare("insert into changes values(?,?,?)").run(projectId,id,JSON.stringify(local));
    publish(path,local);
    publish(path,{...event,...patch});
    const item = (await snapshot())[title];
    assert.equal(item.priority,expected);
    assert.equal(item.events.length,1);
    assert.equal(item.events[0].priority,expected);
    await mount(); await click(row(title).querySelector(".row"));
    assert.equal(field("priority").value,expected);
    await click("取消");
    assert.deepEqual((await snapshot())[title],item);
  }
  ctx.diagnostic("evidence: 同一 ID 与时间戳，本机 P1 加共享显式清空/省略/P3，列表与详情重载为空/P1/P3，历史无重复");
});
test("弹窗打开后同一时间戳的共享清空拒绝旧单条和批量写入，刷新重新确认才可修改", async ctx => {
  const title = "StaleSameTime";
  await action("addTask",{title, agentId:"tl", priority:"P1"});
  const old = (await snapshot())[title];
  await mount(); await click(box(title)); await click("批量编辑"); await set(field("priority"),"P2");
  const event = {id:old.id,at:old.updatedAt,agentId:"tl",status:old.status,title,message:"concurrent change"};
  publish(path,{...event,priority:""});
  const current = (await snapshot())[title];
  assert.equal(current.updatedAt,old.updatedAt); assert.equal(current.priority,"");
  await click(submit()); await wait(() => !find("dialog"));
  assert.equal((await snapshot())[title].priority,"");
  assert.match(text(),/失败\s*1/); assert.ok(box(title).checked);
  await click("批量编辑"); await set(field("priority"),"P2"); await click(submit());
  await wait(() => !find("dialog") && !count());
  const next = (await snapshot())[title]; assert.equal(next.priority,"P2");
  await click(row(title).querySelector(".row")); await set(field("priority"),"P3");
  publish(path,{...event,at:next.updatedAt,priority:""});
  await click(submit()); await wait(() => /已更新|他人更新/.test(text()));
  assert.equal((await snapshot())[title].priority,"");
  assert.throws(() => publish(path,{...event,at:new Date(Date.parse(next.updatedAt)+50).toISOString(),priority:"P3"},
    {expectedAt:next.updatedAt,expectedTicket:next.ticketVersion}), /他人更新/);
  assert.equal((await snapshot())[title].priority,"");
  ctx.diagnostic("evidence: 同时间戳并发清空，旧批量和单条均拒绝，锁内拒绝过期写入，重载重开后只写失败项");
});
test("相同优先级、状态、负责人不触发批量写入，改回原值后再次禁用", async ctx => {
  for (const title of ["SameOne", "SameTwo"]) await action("addTask", { title, agentId: "tl", priority: "P1" });
  await mount();
  const before = await snapshot(), start = writes.length;
  await click(box("SameOne")); await click(box("SameTwo")); await click("批量编辑");
  await set(field("priority"), "P1");
  assert.ok(submit().disabled, "identical priority must not save");
  await set(field("status"), "todo"); await set(field("agentId"), "tl");
  assert.ok(submit().disabled);
  await set(field("priority"), ""); assert.ok(!submit().disabled);
  await set(field("priority"), "P1"); assert.ok(submit().disabled);
  find("dialog form").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await delay(25);
  assert.equal(writes.length, start); assert.deepEqual(await snapshot(), before);
  await click("取消");
  ctx.diagnostic("evidence: 两个 P1 任务重新选 P1、同状态和负责人时禁提交，清空可提交，改回 P1 后强制提交仍零写入");
});
test("未连接共享工单时，单条和批量均显式传 expectedTicket:null", async ctx => {
  const { project: local } = await apply("addProject", { name: "Offline", path: project("offline") });
  connect().prepare("delete from projectLinks where project=?").run(local.id);
  const send = (method, body) => apply(method, { ...body, projectId: local.id });
  for (const title of ["OfflineOne", "OfflineTwo"]) await send("addTask", { title, agentId: "tl" });
  await mount(); await click("Offline"); await wait(() => find(".nav.project.selected")?.textContent === "Offline");
  await click("任务看板"); await wait(() => box("OfflineOne"));
  const start = writes.length;
  await click(row("OfflineOne").querySelector(".row")); await set(field("priority"), "P1"); await click(submit());
  await wait(() => !find("dialog"));
  assert.equal(writes.length, start + 1);
  await click(box("OfflineOne")); await click(box("OfflineTwo")); await click("批量编辑");
  await set(field("priority"), "P2"); await click(submit()); await wait(() => !find("dialog") && !count());
  assert.equal(writes.length, start + 3);
  for (const payload of writes.slice(start)) {
    assert.equal(payload.projectId, local.id);
    assert.ok(Object.hasOwn(payload, "expectedTicket"));
    assert.equal(payload.expectedTicket, null);
    assert.ok(payload.expectedAt);
  }
  const tasks = (await send("snapshot")).tasks;
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every(t => !t.shared && t.priority === "P2"));
  ctx.diagnostic("evidence: 未连接共享工单，单条 1 次和批量 2 次 updateTask 都显式传 expectedTicket:null 及 expectedAt，两条 P2 持久化");
});
test("混选批量改为 P1 时跳过原 P1 项，只写 P2 项；多字段只要有一项变化就更新", async ctx => {
  await action("addTask", { title: "MixedOne", agentId: "tl", priority: "P1" });
  await action("addTask", { title: "MixedTwo", agentId: "review", priority: "P2" });
  const select = async () => {
    await click(box("MixedOne")); await click(box("MixedTwo")); await click("批量编辑");
    await set(field("priority"), "P1");
  };
  await mount();
  const before = await snapshot(), start = writes.length;
  await select(); await click(submit()); await wait(() => !find("dialog") && !count());
  assert.deepEqual(writes.slice(start).map(p => p.taskId), [before.MixedTwo.id]);
  const saved = await snapshot();
  assert.deepEqual(saved.MixedOne, before.MixedOne);
  assert.equal(saved.MixedTwo.priority, "P1");
  assert.match(text(), /成功\s*1，失败\s*0/);
  await select(); assert.ok(submit().disabled);
  await set(field("agentId"), "tl"); await click(submit()); await wait(() => !find("dialog") && !count());
  assert.deepEqual(writes.slice(start + 1).map(p => p.taskId), [before.MixedTwo.id]);
  const updated = await snapshot();
  assert.deepEqual(updated.MixedOne, before.MixedOne);
  assert.equal(updated.MixedTwo.agentId, "tl"); assert.equal(updated.MixedTwo.priority, "P1");
  ctx.diagnostic("evidence: 混选 P1、P2 设为 P1 仅写原 P2 项，成功 1 失败 0，原 P1 含历史不变；同优先级改负责人也仅写变更项");
});
