import { defaultAgents } from "./roles.mjs";
import { chromium } from "playwright";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import assert from "node:assert/strict";
const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-ui-")));
const root = join(home, "First");
mkdirSync(root);
process.env.AGENT_DESK_HOME = home;
process.env.AGENT_DESK_SAMPLE_ROOT = root;
const second = join(home, "Second");
mkdirSync(second);
let browser;
const shuffleKeys = (v) =>
  Array.isArray(v)
    ? v.map(shuffleKeys)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v)
            .sort(() => Math.random() - 0.5)
            .map(([k, x]) => [k, shuffleKeys(x)])
        )
      : v;
try {
  const { readRoute } = await import("./routes.mjs");
  const { apply } = await import("./store.mjs");
  const { reportEvent } = await import("./events.mjs");
  const { finishChat } = await import("./chat.mjs");
  const errors = [];
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1390, height: 875 },
  });
  page.setDefaultTimeout(5500);
  page.on("pageerror", (e) => errors.push(e));
  const setupCalls = [];
  let cloned;
  let copied = "",
    requestedLogin,
    implementationRequested;
  await page.exposeFunction("desk", async (action, payload) => {
    if (action === "accountStatus")
      return (await apply("listAccounts", {})).map((row) => ({
        ...row,
        loggedIn: row.provider === "claude" ? row.id === "default" : null,
        identity:
          row.provider === "claude" && row.id === "default" ? "te***@example.test" : "",
      }));
    if (action === "loginAccount") {
      requestedLogin = payload;
      return { started: true };
    }
    if (action === "submitRequirement") implementationRequested = payload.implement;
    if (action === "chooseFolder") return second;
    // Cloning needs the network. The smoke test checks the request and registers a local folder.
    if (action === "listRepos")
      return {
        gh: true,
        auth: true,
        repos: [
          { name: "acme/shop", url: "https://github.com/acme/shop.git", private: true, description: "商城", updated: "" },
          { name: "acme/docs", url: "https://github.com/acme/docs.git", private: false, description: "", updated: "" },
        ],
      };
    if (action === "cloneProject") {
      cloned = payload;
      const target = join(payload.parent, payload.folder ?? "shop");
      mkdirSync(target);
      return await apply("addProject", { path: target, name: payload.name, template: payload.template, projectId: payload.projectId });
    }
    // 辅助配置 runs local commands and a model. The smoke test answers for them.
    if (action === "setupCheck" || action === "setupAdvise" || action === "setupRun") {
      setupCalls.push({ action, ...payload });
      const step = (id, title, state, extra = {}) => ({ id, title, state, detail: title + "。", ...extra });
      const steps = [
        step("git", "项目是 Git 仓库", "ok"),
        step("team", "全栈与独立审查成员", "ok"),
        action === "setupRun"
          ? step("docker", "启动 Docker", "ok")
          : step("docker", "启动 Docker", "todo", { action: "startDocker", does: "在本机打开 Docker Desktop。" }),
        step("script", "测试脚本", "ok"),
      ];
      if (action === "setupRun") return { steps, message: "已执行：启动 Docker" };
      if (action === "setupCheck") return { steps };
      return {
        steps,
        summary: "还需要启动 Docker，其余已就绪。",
        explain: { docker: "测试要在容器里运行，所以需要 Docker。" },
        reasons: { files: "与登录页最相关" },
        values: {
          paths: ["src"],
          files: ["src/index.js", "src/login.js"],
          test: "test",
          image: "agentdesk-test/" + payload.projectId + ":0123456789ab",
          repo: "",
          base: "main",
          workflow: "",
          verifyUrl: "",
        },
        issues: [],
      };
    }
    if (action === "copyText") {
      copied = payload.text;
      return true;
    }
    // The Mac app relays results through Swift dictionaries, which do not keep key order.
    return shuffleKeys(
      await apply(action, payload, {
        kick: () => {},
        chat: (projectId, id) =>
          setTimeout(
            () =>
              finishChat(projectId, id, {
                text: "目前有一项需求待验收。",
                proposal: { title: "日报支持导出", description: "导出当日日报" },
              }),
            100
          ),
      })
    );
  });
  await page.goto(new URL("./dist/index.html", import.meta.url).href);
  const click = (name, scope = page) =>
    scope.getByRole("button", { name, exact: true }).click();
  const input = (name) => page.locator('[name="' + name + '"]');
  const shot = async (name) => {
    if (process.env.SHOTS)
      await page.screenshot({ path: join(process.env.SHOTS, name + ".png") });
  };
  await page.locator("h1").getByText("Sample").waitFor();
  await shot("AgentDesk");
  const file = join(root, ".agentdesk", "project.json");
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs", "Design.md"), "# Example design and milestones");
  writeFileSync(
    file,
    JSON.stringify({
      ...JSON.parse(readFileSync(file, "utf8")),
      documentRoots: ["docs/Design.md"],
    })
  );
  await click("项目资料");
  await page.locator(".library nav").getByText("Design", { exact: true }).click();
  await page.getByText("# Example design and milestones", { exact: true }).waitFor();
  await page.locator(".library nav").getByText("项目使用说明", { exact: true }).click();
  await shot("AgentDesk-project-hub");
  await click("Agent 团队");
  assert.equal(await page.locator(".person .effort-badge").count(), 10);
  const person = (id) => page.locator(`.person[data-agent-id="${id}"]`);
  for (const [name, ids] of [
    ["决策层", ["tl", "architect"]],
    ["执行层", ["fullstack", "ux", "content", "refactor"]],
    ["独立质量保障层",["tester","review"]],
    ["按需启用",["arbitrator","summarizer"]],
  ]) {
    const layer = page
      .locator(".team-group")
      .filter({ has: page.getByRole("heading", { name, exact: true }) });
    const members = await layer
      .locator(".person")
      .evaluateAll((cards) => cards.map((card) => card.dataset.agentId));
    assert.deepEqual(members.sort(), ids.sort());
  }
  for (const { id, name, model, effort } of defaultAgents) {
    const card = person(id);
    assert.equal(await card.locator("h3").innerText(), name);
    if (["fullstack", "refactor", "tl", "review"].includes(id))
      assert.equal(await card.locator("b").innerText(), model);
    assert.equal(
      (await card.locator(".effort-badge__value").innerText()).toLowerCase(),
      effort
    );
  }
  await shot("AgentDesk-team");
  const edit = async (id) => {
    await person(id).click();
    await page.locator("dialog select[name=provider]").waitFor();
  };
  const save = async () => {
    await click("保存并同步");
    await page.locator("dialog").waitFor({ state: "hidden" });
  };
  await edit("fullstack");
  assert.equal(await input("account").inputValue(), "default");
  await input("account").selectOption("secondary");
  await shot("AgentDesk-settings");
  await save();
  assert.equal(readRoute(root, "fullstack").account, "secondary");
  await person("fullstack")
    .getByText(/第二账号/)
    .waitFor();
  await edit("fullstack");
  assert.equal(await input("account").inputValue(), "secondary");
  await input("account").selectOption("default");
  await save();
  assert.equal(readRoute(root, "fullstack").account ?? "default", "default");
  await edit("fullstack");
  await input("provider").selectOption("Google");
  assert.equal(await input("model").inputValue(), "Gemini 4 Hydrogen");
  assert.equal(await input("effort").inputValue(), "high");
  assert.equal(await input("effort").locator("option").count(), 4);
  await input("effort").selectOption("low");
  await page.getByText(/切换提供商后/).waitFor();
  assert.equal(readRoute(root, "fullstack").provider, "claude");
  await save();
  assert.deepEqual(readRoute(root, "fullstack"), {
    provider: "gemini",
    model: "gemini-4-hydrogen-low",
    effort: "low",
  });
  await page.reload();
  await click("Agent 团队");
  await edit("fullstack");
  assert.equal(await input("provider").inputValue(), "Google");
  assert.equal(await input("effort").inputValue(), "low");
  await input("provider").selectOption("OpenAI");
  await input("model").selectOption("GPT-6.2 Sol");
  await input("effort").selectOption("medium");
  await save();
  assert.deepEqual(readRoute(root, "fullstack"), {
    provider: "codex",
    model: "gpt-6.2-sol",
    effort: "medium",
  });
  await edit("tl");
  await page.getByText(/无法切换当前聊天/).waitFor();
  await click("取消");
  await edit("ux");
  assert.equal(await input("model").inputValue(), "Gemini 4 Hydrogen");
  await input("effort").selectOption("xhigh");
  await save();
  assert.equal(readRoute(root, "ux").model, "gemini-4-hydrogen-xhigh");
  await click("提需求");
  assert.ok(await input("implement").isDisabled());
  await click("账号与自动化");
  await page.getByText("已登录", { exact: true }).waitFor();
  await page.getByText("未登录", { exact: true }).waitFor();
  await page.getByText("te***@example.test").waitFor();
  const platform = (id) => page.locator('[data-platform="' + id + '"]');
  for (const id of ["claude", "codex", "gemini", "copilot", "cursor", "opencode"])
    await platform(id).getByText("默认账号").waitFor();
  const codex = platform("codex");
  await codex.locator("summary").click();
  await codex.getByText("GPT-6.3 Astra", { exact: true }).waitFor();
  await codex.locator("summary").click();
  await click("添加账号", codex);
  await codex.getByLabel("账号别名").fill("开发账号");
  await click("确认添加", codex);
  const extra = codex.locator(".account-line").filter({ hasText: "开发账号" });
  await click("在终端登录", extra);
  await codex.getByText(/在终端按回车/).waitFor();
  const added = (await apply("listAccounts", {})).find((a) => a.label === "开发账号");
  assert.deepEqual(requestedLogin, { provider: "codex", account: added.id });
  await page.evaluate(() => {
    window.agentDeskWeb = true;
  });
  await click("刷新状态");
  await click("复制登录命令", extra);
  await codex.getByText(/已复制/).waitFor();
  assert.equal(copied, "node login.mjs codex " + added.id);
  copied = "";
  await page.evaluate(() => {
    window.agentDeskWeb = false;
  });
  await click("Agent 团队");
  await edit("fullstack");
  await input("account").selectOption(added.id);
  await save();
  assert.equal(readRoute(root, "fullstack").account, added.id);
  await person("fullstack")
    .getByText(/开发账号/)
    .waitFor();
  await edit("fullstack");
  assert.equal(await input("account").inputValue(), added.id);
  await input("provider").selectOption("Google");
  assert.equal(await input("account").inputValue(), "default");
  await click("取消");
  await click("账号与自动化");
  await extra.waitFor();
  if (process.env.SHOTS) {
    await page.locator(".toast").waitFor({ state: "hidden" });
    await page.locator("main").evaluate((main) => (main.scrollTop = 0));
    await shot("AgentDesk-platforms");
  }
  // A pending choice must survive several 2.5 s sync cycles.
  await page.locator(".automation select").selectOption("5");
  await input("paths").fill("src");
  await page.getByText(/L5 配置引导/).waitFor();
  await page.waitForTimeout(6000);
  assert.equal(await page.locator(".automation select").inputValue(), "5");
  assert.equal(await input("paths").inputValue(), "src");
  await page.locator(".automation select").selectOption("3");
  await input("paths").fill("src");
  await input("files").fill("src/index.js");
  await input("test").fill("test");
  assert.ok(await page.getByRole("button", { name: "保存自动化设置" }).isDisabled());
  await input("confirmed").check();
  await click("保存自动化设置");
  await page.getByText(/已保存 · L3/).waitFor();
  await page.locator("main").evaluate((main) => (main.scrollTop = 0));
  await shot("AgentDesk-automation");
  await page.getByLabel(/暂停项目自动化/).check();
  await click("保存自动化设置");
  await page.getByText(/已保存 · L3.*已暂停/).waitFor();
  await click("提需求");
  assert.ok(await input("implement").isDisabled());
  await click("账号与自动化");
  await page.getByLabel(/暂停项目自动化/).uncheck();
  await input("confirmed").check();
  await click("保存自动化设置");
  await page.getByText("已保存 · L3", { exact: true }).waitFor();
  // 辅助配置: check, allow the TL to read the structure, allow one action, then save.
  await click("辅助配置");
  await page.getByLabel("目标等级").selectOption("3");
  await page.getByLabel(/希望团队主要处理/).fill("登录页");
  await page.getByLabel(/希望团队主要处理/).press("Enter");
  await click("开始检查");
  await page.getByText("允许 TL 读取项目结构吗？").waitFor();
  await click("允许");
  await page.getByText("TL：测试要在容器里运行，所以需要 Docker。").waitFor();
  await page.getByText("允许后将：在本机打开 Docker Desktop。").waitFor();
  await click("允许");
  await page.getByText("已执行：启动 Docker").waitFor();
  await page.getByText("确认 L3 配置").waitFor();
  await page.getByText("src/index.js、src/login.js").waitFor();
  await click("允许并保存");
  // Saving creates a new revision, which closes the assistant.
  await page.locator(".assistant").waitFor({ state: "detached" });
  assert.deepEqual(
    setupCalls.map((c) => [c.action, c.level, c.goal ?? c.step ?? ""]),
    [
      ["setupCheck", 3, ""],
      ["setupAdvise", 3, "登录页"],
      ["setupRun", 3, "docker"],
    ]
  );
  const assisted = (await apply("snapshot")).project.automation;
  assert.deepEqual([assisted.level, assisted.files, assisted.test], [3, ["src/index.js", "src/login.js"], "test"]);
  assert.match(assisted.image, /^agentdesk-test\/[a-f0-9]{20}:0123456789ab$/);
  await click("添加项目");
  await click("选择");
  await click("添加项目", page.locator("dialog"));
  await page.getByRole("heading", { name: "Second" }).waitFor();
  const snap = await apply("snapshot");
  const projectId = snap.projects.find((a) => a.name === "Second").id;
  assert.deepEqual(
    (await apply("snapshot", { projectId })).project.agents,
    snap.project.agents
  );
  assert.equal((await apply("snapshot", { projectId })).tasks.length, 0);
  assert.equal((await apply("snapshot", { projectId })).project.automation.level, 0);
  assert.equal(snap.project.automation.level, 3);
  await click("新建任务");
  await input("title").fill("独立测试任务");
  await input("description").fill("独立验收");
  await click("创建任务");
  await page.getByText("独立测试任务", { exact: true }).click();
  await input("agentId").selectOption("review");
  await input("status").selectOption("running");
  await input("message").fill("开始实测");
  await click("保存更新");
  await page.locator(".row .running").waitFor();
  const [task] = (await apply("snapshot", { projectId })).tasks;
  assert.equal(task.agentId, "review");
  await reportEvent(
    {
      id: task.id,
      title: task.title,
      status: "review",
      agentId: "review",
      message: "测试已回报",
      tokens: 45,
      requestedEffort: "high",
      effort: "medium",
      model: "gpt-6.2-sol",
    },
    { projectPath: second }
  );
  await page.locator(".row .review").waitFor();
  await page.getByText("独立测试任务", { exact: true }).click();
  await page.getByText(/45 tokens/).waitFor();
  assert.deepEqual(
    await page.locator(".event-effort .effort-badge__value").allInnerTexts(),
    ["High", "Medium"]
  );
  await click("关闭");
  await click("项目日报");
  await click("复制日报");
  assert.match(copied, /测试已回报/);
  await click("Agent 团队");
  await click("添加成员");
  for (const [k, v] of Object.entries({
    name: "Test Agent",
    id: "agent-2",
  }))
    await input(k).fill(v);
  await input("effort").selectOption("xhigh");
  await save();
  assert.equal(readRoute(second, "agent-2").effort, "xhigh");
  await edit("fullstack");
  await input("provider").selectOption("Anthropic");
  await save();
  assert.equal(readRoute(second, "fullstack").provider, "claude");
  assert.equal(readRoute(root, "fullstack").provider, "codex");
  await page.getByText("Test Agent", { exact: true }).waitFor();
  assert.equal(
    await page
      .locator(".person")
      .filter({ hasText: "Test Agent" })
      .locator(".effort-badge__value")
      .innerText(),
    "XHigh"
  );
  await click("Sample");
  await page.getByRole("heading", { name: "Sample" }).waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(), /独立测试任务/);
  await page.setViewportSize({ width: 1000, height: 660 });
  await shot("AgentDesk-compact");
  await click("活动记录");
  await click("项目设置");
  await click("接入指南");
  await click("复制给技术负责人");
  assert.ok(copied.includes(snap.project.id));
  assert.ok(copied.includes(snap.project.path));
  assert.ok(!copied.includes(projectId));
  await click("任务看板");
  await page.locator("select[aria-label=状态]").selectOption("done");
  assert.equal(
    await page.locator("main").evaluate((e) => e.scrollWidth <= e.clientWidth),
    true
  );
  await page.reload();
  await click("Second");
  await page.locator(".row").getByText("独立测试任务", { exact: true }).waitFor();
  await click("Sample");
  await page.getByRole("heading", { name: "Sample" }).waitFor();
  await page.setViewportSize({ width: 1300, height: 850 });
  await click("TL 对话");
  await click("汇报一下当前进度");
  await page.getByText("目前有一项需求待验收。", { exact: true }).waitFor();
  await page.getByRole("button", { name: /填入需求表单/ }).click();
  assert.equal(await input("title").inputValue(), "日报支持导出");
  await page.getByRole("tab", { name: "对话" }).click();
  await input("message").fill("");
  assert.ok(await page.getByRole("button", { name: "发送" }).isDisabled());
  await shot("AgentDesk-chat");
  await click("提需求");
  await input("title").fill("在项目日报中按成员筛选");
  await input("message").fill(
    "我想查看一位成员当天的交付和待确认事项。打开日报时默认显示全员，切换成员后只显示该成员的工作。"
  );
  assert.ok(!(await input("implement").isChecked()));
  await input("implement").check();
  await shot("AgentDesk-intake");
  await click("提交给 Tech Leader");
  await page
    .locator(".chat-card")
    .getByText("已提交，等待技术负责人接单")
    .first()
    .waitFor();
  assert.equal(await page.locator('[name="implement"]').count(), 0);
  assert.equal(
    (await apply("snapshot", { projectId: snap.project.id })).tasks.filter(
      (t) => t.isRequirement
    ).length,
    1
  );
  assert.equal(implementationRequested, true);
  await click("执行治理");
  await page.locator(".governance").waitFor();
  await click("缺陷登记");
  await click("决策中心");
  await click("成本与用量");
  await page.getByLabel("用量分组").selectOption("account");
  await click("治理设置");
  const calls = await input("maxCalls").inputValue();
  await input("maxCalls").fill("10");
  await click("保存治理设置");
  await page.getByRole("button",{name:"保存治理设置"}).and(page.locator(":disabled")).waitFor();
  assert.equal(await input("maxCalls").inputValue(),"10");
  await page.locator("main").evaluate((e) => e.scrollTop = 0);
  await shot("AgentDesk-governance");
  await input("maxCalls").fill(calls);
  await click("保存治理设置");
  await page.getByRole("button",{name:"保存治理设置"}).and(page.locator(":disabled")).waitFor();
  await click("执行记录");
  await page.locator(".gov-line summary").first().click();
  await shot("AgentDesk-flow");
  // 添加项目 from a remote repository.
  await click("添加项目");
  await page.getByRole("tab", { name: "远端仓库" }).click();
  await page.getByPlaceholder("搜索 2 个仓库").fill("shop");
  await page.getByRole("option", { name: /acme\/shop/ }).click();
  assert.equal(await input("url").inputValue(), "https://github.com/acme/shop.git");
  await input("parent").fill(home);
  await page.getByText("将克隆到 " + home + "/shop").waitFor();
  await click("克隆并添加");
  await page.getByRole("heading", { name: "shop" }).waitFor();
  assert.deepEqual(
    [cloned.url, cloned.parent, cloned.folder, cloned.template],
    ["https://github.com/acme/shop.git", home, undefined, "copy"]
  );
  // A local folder shows whether it is a Git repository before it is added.
  await click("添加项目");
  await input("path").fill(root);
  await input("path").blur();
  await page.getByText(/不是 Git 仓库|Git 仓库 ·/).waitFor();
  await click("取消");
  assert.deepEqual(errors, []);
  console.log("UI smoke OK");
} finally {
  await browser?.close();
  rmSync(home, { recursive: true, force: true });
}
