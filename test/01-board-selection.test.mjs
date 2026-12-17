import { project } from "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { apply } from "../src/store.mjs";

const { JSDOM } = createRequire(import.meta.url)("jsdom");

test("生产看板：逐行点击、筛选全选和取消后 checked、全选状态、已选数及批量提交 ID 一致", async (ctx) => {
  const path = project("board-selection");
  const { project: { id: projectId } } = await apply("addProject", { path, name: "Selection" });
  const action = (name, payload = {}) => apply(name, { projectId, ...payload });
  const titles = ["Alpha", "Beta", "Gamma"];
  for (const title of titles) {
    await action("addTask", { title, agentId: "tl", description: title + " content" });
  }
  const tasks = Object.fromEntries((await action("snapshot")).tasks.map(t => [t.title, t]));
  await action("updateTask", { taskId: tasks.Beta.id, status: "blocked", expectedAt: tasks.Beta.updatedAt });

  const w = new JSDOM('<div id="root"></div>', { runScripts: "outside-only", url: "http://localhost/" }).window;
  ctx.after(() => w.close());
  w.HTMLElement.prototype.scrollTo = () => {};
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const interval = w.setInterval.bind(w);
  let poll;
  w.setInterval = (cb, ms) => {
    if (ms !== 2500) return interval(cb, ms);
    poll = cb;
    return 0;
  };
  Object.defineProperty(w.document, "hidden", { value: false });
  const writes = [], errors = [];
  w.addEventListener("error", e => errors.push(e.error || Error(e.message)));
  w.desk = async (method, payload) => {
    if (method === "updateTask") writes.push(payload.taskId);
    return apply(method, payload);
  };
  const find = selector => w.document.querySelector(selector);
  const button = label => Array.from(w.document.querySelectorAll("button")).find(el => el.textContent.trim() === label);
  const box = title => find(`.task-select-slot input[aria-label="选择 ${title}"]`);
  async function wait(fn) {
    for (let i = 0; i < 150; i++) {
      if (errors.length) throw errors[0];
      if (fn()) return;
      await delay(10);
    }
    assert.fail("等待超时：" + fn);
  }
  async function click(el) {
    if (typeof el === "string") el = button(el);
    assert.ok(el && !el.disabled, "控件存在且可点击");
    el.click();
    await delay(15);
    if (errors.length) throw errors[0];
  }
  async function set(el, value) {
    el.value = value;
    assert.equal(el.value, value);
    el.dispatchEvent(new w.Event("change", { bubbles: true }));
    await delay(15);
  }
  function check(expected, visible = titles) {
    assert.equal(find("dialog"), null, "选择操作不打开任务详情");
    for (const title of titles) {
      if (!visible.includes(title)) {
        assert.equal(box(title), null, title + " 已被筛除");
        continue;
      }
      assert.equal(box(title).checked, expected.includes(title), title + " checked");
    }
    const pressed = !expected.length ? "false" : expected.length === visible.length ? "true" : "mixed";
    assert.equal(button("全选当前结果").getAttribute("aria-pressed"), pressed);
    assert.equal(find(".batch-actions span").textContent.trim(), `已选 ${expected.length}`);
    assert.equal(button("取消全选").disabled, !expected.length);
    assert.equal(button("批量编辑").disabled, !expected.length);
    ctx.diagnostic(`checked=[${expected.join(",")}] 全选=${pressed} 已选=${expected.length} 批量编辑可用=${!!expected.length} 未打开详情`);
  }

  w.eval(readFileSync(new URL("../dist/app.js", import.meta.url), "utf8"));
  await wait(() => button("任务看板"));
  await click("任务看板");
  await wait(() => box("Alpha"));
  check([]);
  await click(box("Alpha"));
  check(["Alpha"]);
  await click(box("Beta"));
  check(["Alpha", "Beta"]);
  await poll();
  await delay(15);
  check(["Alpha", "Beta"]);
  await click(box("Alpha"));
  check(["Beta"]);
  await click(box("Beta"));
  check([]);

  const filter = find('.filters select[aria-label="状态"]');
  await set(filter, "todo");
  await click("全选当前结果");
  check(["Alpha", "Gamma"], ["Alpha", "Gamma"]);
  await set(filter, "");
  check(["Alpha", "Gamma"]);
  await click("全选当前结果");
  check(titles);
  await click("取消全选");
  check([]);
  assert.deepEqual(writes, [], "仅选择和取消不写入任务");

  await click("全选当前结果");
  await click(box("Beta"));
  check(["Alpha", "Gamma"]);
  await click("批量编辑");
  await wait(() => find('dialog select[name="priority"]'));
  assert.equal(find("dialog form p").textContent.trim(), "已选 2");
  const priority = ["P0", "P1", "P2", "P3"].find(p => p !== tasks.Alpha.priority && p !== tasks.Gamma.priority);
  await set(find('dialog select[name="priority"]'), priority);
  await click(find("dialog footer button.primary"));
  await wait(() => !find("dialog") && find(".batch-result"));
  assert.deepEqual([...writes].sort(), [tasks.Alpha.id, tasks.Gamma.id].sort(), "仅更新仍勾选的 Alpha 和 Gamma");
  ctx.diagnostic(`批量 updateTask 目标仅为 Alpha、Gamma，实际 ID=[${writes.join(",")}]`);
  check([]);
});
