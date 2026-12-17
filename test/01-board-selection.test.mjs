import { project } from "./setup.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { apply } from "../src/store.mjs";
const { JSDOM } = createRequire(import.meta.url)("jsdom");
const bundle = readFileSync(new URL("../dist/app.js", import.meta.url), "utf8");
const key = "agentdesk.recentProjectId";
let w;
after(() => w?.close());
const all = (s) => Array.from(w.document.querySelectorAll(s));
const find = (s) => w.document.querySelector(s);
const button = (name) => all("button").find((b) => b.textContent.trim() === name);
const visible = () => all(".projects button").filter((b) => !b.hidden && w.getComputedStyle(b).display !== "none").map((b) => b.textContent.trim());
const selected = () => find('.projects .selected[aria-pressed="true"]')?.textContent.trim();
const toggle = () => find('[aria-controls="project-list"]');
async function wait(check) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`等待超时：${check} · ${w.document.body.textContent.slice(-300)}`);
}
async function click(el) {
  assert.ok(el && !el.disabled && !el.hidden, "控件存在且可操作");
  el.click();
  await delay(15);
}
function inputValue(input, value) {
  assert.ok(input && !input.disabled, "输入控件可操作");
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set;
  setter.call(input, value);
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  input.dispatchEvent(new w.Event("change", { bubbles: true }));
  assert.equal(input.value, value);
}
async function mount(saved, web = false, bridge = apply, ready = () => selected() || find(".welcome")) {
  w?.close();
  w = new JSDOM('<div id="root"></div>', { runScripts: "outside-only", url: "http://localhost/" }).window;
  w.agentDeskWeb = web;
  w.HTMLElement.prototype.scrollTo = () => {};
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  if (saved !== undefined) w.localStorage.setItem(key, saved);
  w.desk = (action, payload) => bridge(action, payload);
  w.eval(bundle);
  await wait(ready);
}
test("空项目保留新增入口；首次选择首个项目，展开切换后折叠仅显示当前项目，网页和桌面重开按 ID 恢复", async (ctx) => {
  await mount("missing");
  await wait(() => find(".welcome") && w.localStorage.getItem(key) === null);
  assert.ok(find('aside [aria-label="添加项目"]'));
  assert.ok(button("添加项目"));
  assert.deepEqual(visible(), []);
  ctx.diagnostic("evidence: JSDOM 空快照显示欢迎页和新增入口，失效 ID 已清除");
  const { project: a } = await apply("addProject", { name: "First", path: project("first") });
  const { project: b } = await apply("addProject", { name: "Second", path: project("second") });
  for (const p of [a, b]) await apply("addTask", { projectId: p.id, title: p.name + " task", agentId: "tl", description: "selection fixture" });
  await mount();
  assert.equal(selected(), "First");
  assert.deepEqual(visible(), ["First"]);
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  await click(button("任务看板"));
  await wait(() => find(".task-line input"));
  await click(find(".task-line input"));
  assert.ok(find(".task-line input:checked"));
  await click(toggle());
  assert.deepEqual(visible(), ["First", "Second"]);
  await click(button("Second"));
  await wait(() => selected() === "Second" && w.localStorage.getItem(key) === b.id);
  await click(toggle());
  assert.deepEqual(visible(), ["Second"]);
  await click(button("任务看板"));
  // 表头也使用 .task-line；超时输出已包含 Second task，应定位带复选框的实际任务行。
  await wait(() => find(".task-line input[type=checkbox]")?.closest(".task-line")?.textContent.includes("Second task"));
  assert.ok(!find(".task-line input:checked"));
  assert.ok(!find("main").textContent.includes("First task"));
  ctx.diagnostic("evidence: JSDOM 展开列出两个项目；切换后仅显示 Second，任务与勾选未从 First 带入");
  await click(toggle());
  for (const web of [true, false]) {
    await mount(w.localStorage.getItem(key), web);
    assert.equal(selected(), "Second");
    assert.deepEqual(visible(), ["Second"]);
    assert.equal(toggle().getAttribute("aria-expanded"), "false");
    await wait(() => w.localStorage.getItem(key) === b.id);
  }
  ctx.diagnostic("evidence: JSDOM 网页和桌面标志下，新窗口预填上一窗口保存的 Second ID 后均恢复选中且默认折叠；未验证真实客户端重启");
  await mount("deleted-project");
  await wait(() => w.localStorage.getItem(key) === a.id);
  assert.equal(selected(), "First");
  assert.deepEqual(visible(), ["First"]);
  ctx.diagnostic("evidence: JSDOM 历史 ID 不存在时回退 First 并更新持久化 ID");
  const groups = all("aside details");
  assert.equal(groups.length, 2);
  assert.ok(groups.every((g) => !g.open));
  const names = ["项目总览", "PM 对话", "任务看板", "Agent 团队", "执行治理", "活动记录", "项目日报", "项目资料", "账号与自动化", "接入指南", "项目设置"];
  assert.deepEqual(all("aside button.nav:not(.project)").map((b) => b.textContent.trim()).sort(), names.sort());
  for (const name of ["活动记录", "项目日报", "项目资料", "接入指南", "项目设置", "任务看板"]) {
    const item = () => all("aside button.nav").find((b) => b.textContent.trim() === name);
    const group = item().closest("details");
    if (group && !group.open) await click(group.querySelector("summary"));
    await click(item());
    await wait(() => item().getAttribute("aria-current") === "page");
    assert.equal(all('aside button[aria-current="page"]').length, 1);
    assert.ok(!item().closest("details:not([open])"));
    assert.equal(find("main h1").textContent, name);
  }
  ctx.diagnostic("evidence: JSDOM 中 11 个原导航入口均保留；收纳页面可打开，当前页唯一选中且所在组展开");
});

test("折叠时隐藏项目的程序化导航仅影响当前会话，展开明确选择后才更新跨窗口偏好", async (ctx) => {
  const { projects } = await apply("snapshot", {});
  const [a, b] = projects;
  assert.ok(a && b);
  for (const web of [false, true]) {
    await mount(a.id, web);
    await click(toggle());
    await click(button(b.name));
    await wait(() => selected() === b.name && w.localStorage.getItem(key) === b.id);
    await click(toggle());
    assert.deepEqual(visible(), [b.name]);
    const hidden = button(a.name);
    assert.ok(hidden.hidden && !hidden.disabled);
    // Deliberately bypass the visible-control helper to exercise session-only navigation.
    hidden.click();
    await wait(() => selected() === a.name && !button(a.name).disabled);
    assert.deepEqual(visible(), [a.name]);
    assert.equal(w.localStorage.getItem(key), b.id);
    await click(find('header button[title^="刷新"]'));
    await wait(() => selected() === a.name && !button(a.name).disabled);
    assert.equal(w.localStorage.getItem(key), b.id);
    await mount(undefined, web);
    assert.equal(selected(), b.name);
    assert.deepEqual(visible(), [b.name]);
    assert.equal(toggle().getAttribute("aria-expanded"), "false");
    await click(toggle());
    await click(button(a.name));
    await wait(() => selected() === a.name && w.localStorage.getItem(key) === a.id);
    await mount(undefined, web);
    assert.equal(selected(), a.name);
    assert.deepEqual(visible(), [a.name]);
    assert.equal(toggle().getAttribute("aria-expanded"), "false");
  }
  ctx.diagnostic('evidence: JSDOM 两端模式下，隐藏按钮程序化切换及刷新未覆盖本地偏好；无预填新窗口通过真实 store 恢复上次展开选择，明确切回后再次恢复且默认折叠；不代表真实客户端重启');
});

async function navigate(name, heading = name) {
  const item = () => all("aside button.nav:not(.project)").find((b) => b.textContent.trim() === name);
  assert.ok(item(), `保留入口：${name}`);
  const group = item().closest("details");
  if (group && !group.open) await click(group.querySelector("summary"));
  assert.ok(!item().closest("details:not([open])"), `入口已展开：${name}`);
  await click(item());
  await wait(() => item().getAttribute("aria-current") === "page" && find("main h1")?.textContent === heading);
  assert.equal(all('aside button[aria-current="page"]').length, 1);
  assert.ok(!item().closest("details:not([open])"));
}

test("模拟空快照：欢迎页新增入口可打开表单，提交本机目录后选中新项目并保存 ID", async (ctx) => {
  const path = project("welcome-add");
  let empty = true;
  await mount(undefined, true, async (action, payload) => {
    if (empty && action === "snapshot") return { projects: [], project: null, tasks: [], events: [] };
    if (action === "addProject") empty = false;
    return apply(action, payload);
  });
  await click(button("添加项目"));
  await wait(() => find("dialog[open] form.add-project"));
  const input = find('dialog input[name="path"]');
  inputValue(input, path);
  inputValue(find('dialog input[name="name"]'), "Welcome project");
  // HTML 表单中的 button 未显式声明 type 时，DOM 的 type 属性仍为 submit。
  const submit = () => all('dialog form.add-project button').find((el) => el.type === 'submit');
  await wait(() => submit() && !submit().disabled && !submit().hidden);
  await click(submit());
  await wait(() => selected() === "Welcome project" && !find("dialog") && w.localStorage.getItem(key));
  assert.deepEqual(visible(), ["Welcome project"]);
  const saved = w.localStorage.getItem(key);
  const result = await apply("snapshot", { projectId: saved });
  assert.equal(result.project.path, path);
  assert.equal(result.project.name, "Welcome project");
  ctx.diagnostic("evidence: 初始空快照由测试模拟；欢迎页按钮打开表单，实际 addProject 写入隔离存储，保存的 ID 可读取新项目");
});

test("其余五个导航入口可见可点、标题及唯一选中项正确；切换项目后总览和设置不串用数据", async (ctx) => {
  const { project: a } = await apply("addProject", { name: "Navigation A", path: project("nav-a") });
  const { project: b } = await apply("addProject", { name: "Navigation B", path: project("nav-b") });
  for (const p of [a, b]) {
    await apply("addTask", { projectId: p.id, title: p.name + " only", agentId: "tl", description: "navigation fixture" });
  }
  await mount(a.id);
  await navigate("项目总览", a.name);
  assert.ok(find("main .metrics"));
  assert.ok(find("main .overview").textContent.includes("Navigation A only"));
  await navigate("PM 对话", "TL 对话");
  assert.ok(find("main textarea"), "对话输入框可访问");
  await navigate("Agent 团队");
  assert.ok(find("main .team"));
  assert.ok(all("main button").some((el) => el.textContent.trim() === "添加成员"));
  await navigate("执行治理");
  assert.ok(all('main nav[aria-label="治理页面"] button').length > 1);
  const second = all('main nav[aria-label="治理页面"] button')[1];
  await click(second);
  await wait(() => second.getAttribute("aria-pressed") === "true");
  await navigate("账号与自动化");
  assert.ok(find('main select[name="level"]'));
  assert.ok(find('main input[name="paused"]'));
  ctx.diagnostic("evidence: JSDOM 点击项目总览、PM 对话、Agent 团队、执行治理、账号与自动化；断言标题、唯一选中、各页核心控件及治理子页切换");
  await navigate("项目设置");
  const fields = () => all("main form input").map((el) => el.value);
  assert.deepEqual(fields(), [a.name, a.path, a.id]);
  const nameInput = find('main input[name="name"]');
  nameInput.focus();
  inputValue(nameInput, "未保存的 A 名称");
  nameInput.blur();
  await wait(() => fields()[0] === "未保存的 A 名称");
  assert.equal((await apply("snapshot", { projectId: a.id })).project.name, a.name);
  await click(toggle());
  await click(button(b.name));
  await wait(() => selected() === b.name && find("main h1")?.textContent === b.name);
  assert.ok(find("main .overview").textContent.includes("Navigation B only"));
  assert.ok(!find("main").textContent.includes("Navigation A only"));
  await navigate("项目设置");
  assert.deepEqual(fields(), [b.name, b.path, b.id]);
  assert.equal((await apply("snapshot", { projectId: a.id })).project.name, a.name);
  ctx.diagnostic("evidence: JSDOM 在 A 设置派发 input/change 并失焦，确认未保存；切换后 B 总览仅显示 B 任务，设置名称、目录和 ID 均属于 B，隔离存储中的 A 名称未变；非真实键盘输入");
});

test("模拟两端桥接返回不同错误文本：按项目列表识别失效 ID，恢复后默认折叠", async (ctx) => {
  const fallback = (await apply("snapshot", {})).project;
  for (const web of [false, true]) {
    const calls = [];
    await mount("removed-id", web, async (action, payload) => {
      if (action === "snapshot") {
        calls.push(payload.projectId);
        if (payload.projectId === "removed-id") throw new Error(web ? "Not found" : "Invalid project ID");
      }
      return apply(action, payload);
    });
    await wait(() => w.localStorage.getItem(key) === fallback.id);
    assert.deepEqual(calls.slice(0, 2), ["removed-id", undefined]);
    assert.equal(selected(), fallback.name);
    assert.deepEqual(visible(), [fallback.name]);
    assert.equal(toggle().getAttribute("aria-expanded"), "false");
  }
  ctx.diagnostic("evidence: JSDOM 两端标志下模拟不同桥接错误，均通过无 ID 快照确认历史项目失效并保存有效 ID；不代表真实客户端重启验证");
});

test("有效历史项目瞬时读取失败时保留错误及原 ID，重试恢复原项目", async (ctx) => {
  const { project: target } = await apply("addProject", { name: "Transient target", path: project("transient-target") });
  const fallback = await apply("snapshot", {});
  assert.notEqual(fallback.project.id, target.id);
  assert.ok(fallback.projects.some((p) => p.id === target.id));
  for (const web of [false, true]) {
    const calls = [], message = "项目读取暂时不可用";
    let failing = true;
    await mount(target.id, web, async (action, payload) => {
      if (action === "snapshot") {
        calls.push(payload?.projectId);
        if (failing && payload?.projectId === target.id) throw new Error(message);
      }
      return apply(action, payload);
    }, () => find('main [role="alert"]')?.textContent.includes(message) || selected());
    assert.deepEqual(calls.slice(0, 2), [target.id, undefined]);
    assert.ok(find('main [role="alert"]')?.textContent.includes(message));
    assert.equal(selected(), undefined);
    assert.deepEqual(visible(), []);
    assert.equal(w.localStorage.getItem(key), target.id);
    failing = false;
    await click(button("重试"));
    await wait(() => selected() === target.name);
    assert.deepEqual(visible(), [target.name]);
    assert.equal(w.localStorage.getItem(key), target.id);
    assert.equal(toggle().getAttribute("aria-expanded"), "false");
    assert.ok(!find('main [role="alert"]'));
  }
  ctx.diagnostic("evidence: JSDOM 网页及桌面标志下模拟有效 ID 瞬时读取失败，列表仍含该 ID；原错误可见、未改选或覆盖 ID，解除故障后重试恢复原项目并默认折叠");
});

test("失效目标切换：展开点击及折叠隐藏导航均刷新列表并保留当前项目和跨窗口偏好", async (ctx) => {
  const { projects } = await apply("snapshot", {});
  const [a, b, c] = projects;
  assert.ok(a && b && c);
  for (const web of [false, true]) {
    for (const collapsed of [false, true]) {
      let removed = false;
      const bridge = async (action, payload) => {
        if (removed && action === "snapshot" && payload.projectId === c.id) throw new Error("项目不存在");
        const res = await apply(action, payload);
        if (action !== "snapshot") return res;
        const ids = removed ? [a.id, b.id] : [a.id, b.id, c.id];
        return { ...res, projects: res.projects.filter((pr) => ids.includes(pr.id)) };
      };
      await mount(a.id, web, bridge);
      await click(toggle());
      assert.deepEqual(visible(), [a.name, b.name, c.name]);
      await click(button(b.name));
      await wait(() => selected() === b.name && w.localStorage.getItem(key) === b.id);
      assert.equal((await apply("snapshot", { restoreRecent: true })).project.id, b.id);
      if (collapsed) await click(toggle());
      const stale = button(c.name);
      assert.ok(stale && !stale.disabled);
      assert.equal(stale.hidden, collapsed);
      removed = true;
      if (collapsed) stale.click();
      else await click(stale);
      await wait(() => find('main [role="alert"]')?.textContent.includes("目标项目已失效") && !button(c.name));
      assert.equal(selected(), b.name);
      assert.deepEqual(visible(), collapsed ? [b.name] : [a.name, b.name]);
      assert.equal(w.localStorage.getItem(key), b.id);
      assert.equal((await apply("snapshot", { restoreRecent: true })).project.id, b.id);
      await click(find('header button[title^="刷新"]'));
      await wait(() => !find('main [role="alert"]') && !button(b.name).disabled);
      assert.equal(selected(), b.name);
      assert.ok(!button(c.name));
      assert.equal(w.localStorage.getItem(key), b.id);
      assert.equal((await apply("snapshot", { restoreRecent: true })).project.id, b.id);
      await mount(undefined, web, bridge);
      assert.equal(selected(), b.name);
      assert.deepEqual(visible(), [b.name]);
      assert.equal(toggle().getAttribute("aria-expanded"), "false");
      assert.equal(w.localStorage.getItem(key), b.id);
      assert.ok(!button(c.name));
      ctx.diagnostic(`evidence: JSDOM ${web ? "网页" : "桌面"}模式，${collapsed ? "折叠隐藏导航" : "展开点击"}失效目标后提示错误并移除旧按钮，当前项目、刷新、本地 ID、真实 store 偏好及无预填重开均保留第二个项目；通过桥接层模拟第三个项目删除，未实际删除数据库记录或重启客户端`);
    }
  }
});

test("收纳页可操作：活动筛选、日报日期、资料检索与读取、接入复制、自动化编辑及项目设置保存", async (ctx) => {
  const { project: p } = await apply("addProject", { name: "Grouped pages", path: project("grouped-pages") });
  await apply("addTask", { projectId: p.id, title: "Grouped task", agentId: "tl", description: "grouped navigation fixture" });
  const reads = [], copied = [];
  const docs = [{ path: "first.md", title: "第一份资料" }, { path: "second.md", title: "第二份资料" }];
  await mount(p.id, true, async (action, payload) => {
    if (action === "readDocument") {
      reads.push([payload.projectId, payload.path]);
      return { content: "正文：" + payload.path };
    }
    const result = await apply(action, payload);
    if (action !== "snapshot" || result.project?.id !== p.id) return result;
    return { ...result, project: { ...result.project, bridge: { ...result.project.bridge, id: "grouped-fixture", documents: docs } } };
  });
  Object.defineProperty(w.navigator, "clipboard", { configurable: true, value: { writeText: async (value) => { copied.push(value); } } });
  await navigate("活动记录");
  const owner = find('main select[aria-label="成员"]');
  assert.ok(Array.from(owner.options).some((option) => option.value === "tl"));
  inputValue(owner, "tl");
  await wait(() => find("main h2").textContent !== "全部动态");
  assert.ok(find("main").textContent.includes("Grouped task"));
  inputValue(owner, "");
  await wait(() => find("main h2").textContent === "全部动态");
  await navigate("项目日报");
  const date = find('main input[aria-label="日报日期"]'), original = date.value;
  inputValue(date, "2000-01-01");
  await wait(() => find("main h2").textContent.includes("2000-01-01") && find("main .empty"));
  assert.ok(!find("main").textContent.includes("Grouped task"));
  inputValue(date, original);
  await wait(() => find("main h2").textContent.includes(original));
  await click(button("复制日报"));
  await wait(() => copied.length === 1);
  assert.ok(copied[0].includes(original));
  await navigate("项目资料");
  await wait(() => find("main article")?.textContent.includes("正文：first.md"));
  inputValue(find('main input[aria-label="搜索文档标题或路径"]'), "second.md");
  await wait(() => find("main article")?.textContent.includes("正文：second.md"));
  assert.equal(all('main nav[aria-label="项目文档"] button').length, 1);
  assert.deepEqual(reads.at(-1), [p.id, "second.md"]);
  const count = reads.length;
  await click(button("刷新文档"));
  await wait(() => reads.length > count && find("main article")?.textContent.includes("正文：second.md"));
  assert.deepEqual(reads.at(-1), [p.id, "second.md"]);
  await navigate("接入指南");
  await click(button("复制给技术负责人"));
  await wait(() => copied.length === 2);
  assert.ok(copied[1].includes("agentdesk_health"));
  assert.ok(copied[1].includes(p.path));
  await navigate("账号与自动化");
  const level = find('main select[name="level"]'), initial = level.value;
  const alternative = Array.from(level.options).find((option) => !option.disabled && option.value !== initial);
  assert.ok(alternative);
  inputValue(level, alternative.value);
  await wait(() => find('main select[name="level"]').value === alternative.value);
  inputValue(level, initial);
  await wait(() => find('main select[name="level"]').value === initial);
  await navigate("项目设置");
  inputValue(find('main input[name="name"]'), "Grouped renamed");
  await click(button("保存设置"));
  await wait(() => selected() === "Grouped renamed");
  const saved = await apply("snapshot", { projectId: p.id });
  assert.equal(saved.project.name, "Grouped renamed");
  assert.equal(saved.project.path, p.path);
  assert.equal(w.localStorage.getItem(key), p.id);
  ctx.diagnostic("evidence: JSDOM 操作六个收纳页，验证活动筛选、日报日期与复制、资料搜索及刷新、指南复制、自动化等级切换还原和项目改名持久化；资料与剪贴板为模拟，未保存自动化权限或执行任务");
});

test("网页复制允许时优先使用剪贴板，拒绝或不可用时回退原桥接；桌面始终使用原桥接", async (ctx) => {
  const { project: p } = await apply("addProject", { name: "Clipboard", path: project("clipboard") });
  for (const mode of ["allowed", "denied", "missing", "desktop"]) {
    const browser = [], bridge = [];
    await mount(p.id, mode !== "desktop", async (action, payload) => {
      if (action === "copyText") { bridge.push(payload.text); return; }
      return apply(action, payload);
    });
    Object.defineProperty(w.navigator, "clipboard", { configurable: true, value: mode === "missing" ? undefined : {
      writeText: async (text) => {
        browser.push(text);
        if (mode === "denied") throw new w.DOMException("剪贴板写入被拒绝", "NotAllowedError");
      },
    } });
    await navigate("接入指南");
    await click(button("复制给技术负责人"));
    await wait(() => find(".toast")?.textContent.includes("已复制到剪贴板"));
    assert.equal(browser.length, ["allowed", "denied"].includes(mode) ? 1 : 0, mode);
    assert.equal(bridge.length, mode === "allowed" ? 0 : 1, mode);
    if (mode === "denied") assert.equal(bridge[0], browser[0]);
    const copied = bridge[0] ?? browser[0];
    assert.ok(copied.includes("agentdesk_health"));
    assert.ok(copied.includes(p.path));
    assert.equal(find('main [role="alert"]'), null);
    ctx.diagnostic(`evidence: JSDOM ${mode}：Clipboard API 调用 ${browser.length} 次，copyText 调用 ${bridge.length} 次，复制内容包含当前项目路径及接入指南；两种剪贴板均为模拟，未写入系统剪贴板`);
  }
});

test("网页剪贴板及桥接均失败时显示错误，不误报复制成功", async (ctx) => {
  const { project: p } = await apply("addProject", { name: "Clipboard failure", path: project("clipboard-failure") });
  const attempts = [];
  await mount(p.id, true, async (action, payload) => {
    if (action === "copyText") { attempts.push(["bridge", payload.text]); throw new Error("桥接复制失败"); }
    return apply(action, payload);
  });
  Object.defineProperty(w.navigator, "clipboard", { configurable: true, value: {
    writeText: async (text) => { attempts.push(["browser", text]); throw new w.DOMException("拒绝写入", "NotAllowedError"); },
  } });
  await navigate("接入指南");
  await click(button("复制给技术负责人"));
  await wait(() => find('main [role="alert"]')?.textContent.includes("桥接复制失败"));
  assert.deepEqual(attempts.map(([source]) => source), ["browser", "bridge"]);
  assert.equal(attempts[0][1], attempts[1][1]);
  assert.ok(attempts[0][1].includes(p.path));
  assert.equal(find(".toast"), null);
  ctx.diagnostic("evidence: JSDOM 模拟网页剪贴板拒绝及桥接复制失败，确认依次尝试相同内容、显示桥接错误且无成功提示；未访问系统剪贴板");
});

test("项目设置实际输入但不保存，切换项目后不沿用草稿或任务", async (ctx) => {
  const { project: a } = await apply("addProject", { name: "Draft A", path: project("draft-a") });
  const { project: b } = await apply("addProject", { name: "Draft B", path: project("draft-b") });
  for (const p of [a, b]) await apply("addTask", { projectId: p.id, title: p.name + " task", agentId: "tl", description: "draft isolation fixture" });
  await mount(a.id);
  await navigate("项目设置");
  const name = () => find('main input[name="name"]');
  inputValue(name(), "Unsaved A");
  assert.equal(name().value, "Unsaved A");
  await click(toggle());
  await click(button(b.name));
  await wait(() => selected() === b.name && w.localStorage.getItem(key) === b.id);
  await navigate("项目设置");
  assert.equal(name().value, b.name);
  assert.deepEqual(all('main input[readonly]').map((el) => el.value).slice(0, 2), [b.path, b.id]);
  await navigate("任务看板");
  await wait(() => find("main").textContent.includes("Draft B task"));
  assert.ok(!find("main").textContent.includes("Draft A task"));
  assert.equal((await apply("snapshot", { projectId: a.id })).project.name, a.name);
  assert.equal((await apply("snapshot", { projectId: b.id })).project.name, b.name);
  ctx.diagnostic("evidence: JSDOM 派发 input 和 change 事件编辑 A 的项目名称，未保存即切换 B；设置名称、目录、ID 和看板任务均属于 B，存储中两个项目名称未变；未模拟真实客户端重启");
});

test("无预填重开恢复明确选择，后台快照和其他只读客户端不覆盖最近项目", async (ctx) => {
  const { project: a } = await apply("addProject", { name: "Restart A", path: project("restart-a") });
  const { project: b } = await apply("addProject", { name: "Restart B", path: project("restart-b") });
  for (const web of [false, true]) {
    await mount(undefined, web);
    await click(toggle());
    await click(button(a.name));
    await wait(() => selected() === a.name);
    await click(button(b.name));
    await wait(() => selected() === b.name);
    assert.equal(toggle().getAttribute("aria-expanded"), "true");
    assert.ok(visible().includes(a.name));
    assert.ok(visible().includes(b.name));
    w.close();
    await apply("snapshot", { projectId: a.id });
    await apply("snapshot", {});
    await apply("projectContext", { projectId: a.id, rememberProject: true });
    assert.equal((await apply("snapshot", { restoreRecent: true })).project.id, b.id);
    await mount(undefined, web);
    assert.equal(selected(), b.name);
    assert.deepEqual(visible(), [b.name]);
    assert.equal(toggle().getAttribute("aria-expanded"), "false");
    await click(toggle());
    await click(button(a.name));
    await wait(() => selected() === a.name);
    await mount(undefined, web);
    assert.equal(selected(), a.name);
    assert.deepEqual(visible(), [a.name]);
    assert.equal(toggle().getAttribute("aria-expanded"), "false");
    ctx.diagnostic(`evidence: ${web ? "网页" : "桌面"}标志下 JSDOM 从 A 切换到 B，保持展开并关闭窗口；其他快照和只读项目上下文未覆盖数据库选择；无预填新窗口恢复 B，切回 A 后再次无预填恢复 A，均默认折叠；使用真实隔离存储，未重启原生进程`);
  }
});

test("仅成功且明确要求记忆的新增项目更新本机选择，失效选择不覆盖原记录", async (ctx) => {
  const path = project("remember-added");
  const { project: added } = await apply("addProject", { name: "Remember added", path, rememberProject: true });
  const restore = async () => (await apply("snapshot", { restoreRecent: true })).project.id;
  assert.equal(await restore(), added.id);
  await apply("addProject", { name: "Other client", path: project("other-client") });
  await assert.rejects(apply("addProject", { path, rememberProject: true }), /项目目录已注册/);
  await assert.rejects(apply("snapshot", { projectId: "missing-project", rememberProject: true }), /项目不存在/);
  assert.equal(await restore(), added.id);
  await mount(undefined);
  assert.equal(selected(), added.name);
  assert.deepEqual(visible(), [added.name]);
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  ctx.diagnostic("evidence: 隔离数据库记忆成功新增项目；普通新增、重复新增失败及无效切换均未覆盖选择；无预填 JSDOM 桌面窗口恢复新增项目且默认折叠，未使用原生客户端");
});
