import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const store = fileURLToPath(new URL("./store.mjs", import.meta.url));
const workerPath = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const analysisAnswer = "需求分析已返回，验收条件是可见反馈。";
const contract = "接口仅接受已登录用户，请求必须幂等。";
const fullstackAnswer = "前端建议已返回，交付待验证。";
const summaryAnswer = "建议核对两项交付并确认后续验收。";
const question = "请确认访客是否能够使用该功能？";
const clarification = "已确认仅登录用户可使用。";
const plan = {
  summary: "先核对需求，再提供前端建议。",
  tasks: [
    { role: "review", title: "验收条件", brief: "核对需求并列出验收条件。" },
    { role: "fullstack", title: "界面建议", brief: "设计按钮及其反馈。" },
  ],
};

function mockCLI(config) {
  const {
    appendFileSync,
    existsSync,
    readFileSync,
    unlinkSync,
  } = require("node:fs");
  const cli = require("node:path").basename(process.argv[1]);
  const args = process.argv.slice(2);
  const prompt = readFileSync(0, "utf8");
  const model = args[args.indexOf("--model") + 1];
  appendFileSync(
    config.log,
    JSON.stringify({ cli, args, prompt, cwd: process.cwd() }) + "\n"
  );
  const role = /^AgentDesk \/ ([^。]+)/.exec(prompt)?.[1];
  if (role === config.failRole && config.failRole) process.exit(1);
  let answer;
  if (cli === "codex" && role === "tl" && prompt.includes("AGENTDESK_PLAN")) {
    if (
      prompt.includes("需要确认权限") &&
      !prompt.includes(config.clarification)
    ) {
      answer = JSON.stringify({ question: config.question, tasks: [] });
    } else if (prompt.includes("只列出验收条件")) {
      answer = JSON.stringify({ analysis: config.analysisAnswer, tasks: [] });
    } else if (prompt.includes("跨模块反馈")) {
      answer = JSON.stringify({
        summary: config.plan.summary,
        tasks: [
          ...config.plan.tasks,
          { role: "architect", title: "接口契约", brief: "明确访问条件。" },
        ],
      });
    } else if (prompt.includes("需要检查拆分")) {
      answer = JSON.stringify({
        summary: config.plan.summary,
        tasks: [
          ...config.plan.tasks,
          { role: "tl", title: "递归派工", brief: "再次派工。" },
        ],
      });
    } else {
      answer = JSON.stringify(config.plan);
    }
  } else if (
    cli === "codex" &&
    role === "tl" &&
    prompt.includes("AGENTDESK_SUMMARY")
  ) {
    answer = config.summaryAnswer;
  } else if (cli === "codex" && role === "review") {
    if (existsSync(config.failReview)) {
      unlinkSync(config.failReview);
      process.exit(1);
    }
    answer = config.analysisAnswer;
  } else if (cli === "claude" && role === "architect") {
    answer = config.contract;
  } else if (cli === "claude" && role === "fullstack") {
    answer = config.fullstackAnswer;
  } else {
    throw new Error("Unexpected mock dispatch");
  }
  if (cli === "codex") {
    const effort = args
      .find(arg => arg.startsWith("model_reasoning_effort="))
      ?.split('"')[1];
    console.log(
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: answer },
      })
    );
    console.log(
      JSON.stringify({
        type: "turn.completed",
        model,
        effort,
        usage: { input_tokens: 7, output_tokens: 5 },
      })
    );
  } else {
    console.log(
      JSON.stringify({ result: answer, modelUsage: { [model]: {} } })
    );
  }
}

function fixture(t, failRole) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "desk-intake-"));
  const project = join(home, "project");
  const desk = join(home, "desk");
  const temp = join(home, "tmp");
  const bin = join(home, ".local/share/agentdesk-bridge");
  const guard = join(home, "guard.cjs");
  const log = join(home, "calls.jsonl");
  const failReview = join(home, "fail-review");
  const env = {
    HOME: home,
    AGENT_DESK_HOME: desk,
    AGENT_DESK_SAMPLE_ROOT: project,
    PATH: bin,
    TMPDIR: temp,
    NODE_OPTIONS: `--require ${JSON.stringify(guard)}`,
  };
  const workers = [];
  t.after(async () => {
    for (const { child, closed } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
    rmSync(home, { recursive: true, force: true });
  });
  for (const dir of [project, bin, temp]) mkdirSync(dir, { recursive: true });

  // A detached worker can outlive fixture cleanup. Pin all provider launches
  // to the fixture, even if a mock has already been removed.
  writeFileSync(
    guard,
    `const cp = require("node:child_process");
const { join } = require("node:path");
const { syncBuiltinESMExports } = require("node:module");
const spawn = cp.spawn;
const mocks = new Set(["codex", "claude", "agy"]);
cp.spawn = (command, ...args) => {
  if (mocks.has(command)) return spawn(join(${JSON.stringify(bin)}, command), ...args);
  if (command === process.execPath) return spawn(command, ...args);
  throw new Error("Unexpected subprocess in intake test");
};
syncBuiltinESMExports();`
  );

  const mock =
    "#!" +
    process.execPath +
    "\n(" +
    mockCLI.toString() +
    ")(" +
    JSON.stringify({
      log,
      failReview,
      failRole,
      contract,
      plan,
      question,
      clarification,
      summaryAnswer,
      analysisAnswer,
      fullstackAnswer,
    }) +
    ");\n";
  for (const name of ["codex", "claude", "agy"])
    writeFileSync(join(bin, name), mock, { mode: 0o700 });

  function request(action, payload) {
    const id = randomUUID();
    const response = spawnSync(process.execPath, [store], {
      env,
      cwd: project,
      input: JSON.stringify({ id, action, payload }) + "\n",
      encoding: "utf8",
      timeout: 5000,
    });
    assert.ifError(response.error);
    assert.equal(response.status, 0, response.stderr);
    const decoded = JSON.parse(response.stdout);
    assert.equal(decoded.id, id);
    return decoded;
  }

  function apply(action, payload) {
    const response = request(action, payload);
    assert.equal(response.error, undefined, response.error);
    return response.result;
  }

  function startWorker(id) {
    const child = spawn(process.execPath, [workerPath, projectId, id], {
      env,
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const diagnostics = [];
    child.stdout.on("data", chunk => diagnostics.push(chunk.toString()));
    child.stderr.on("data", chunk => diagnostics.push(chunk.toString()));
    child.on("error", error => diagnostics.push(error.message));
    const closed = new Promise(resolve => child.once("close", resolve));
    workers.push({ child, closed, diagnostics });
    return closed;
  }

  function calls() {
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
      .trimEnd()
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line));
  }

  const { project: record } = apply("snapshot");
  const projectId = record.id;
  const tl = record.agents.find(agent => agent.id === "tl");
  apply("saveAgent", {
    projectId,
    syncDispatch: true,
    expectedRoute: JSON.stringify([tl.provider, tl.model, tl.effort]),
    agent: { ...tl, model: "GPT-6.2 Sol", effort: "medium" },
  });

  async function waitFor(id, status) {
    const expires = Date.now() + 8000;
    let snapshot, parent;
    do {
      snapshot = apply("snapshot", { projectId });
      parent = snapshot.tasks.find(task => task.id === id);
      if (
        parent &&
        [status, "blocked", "failed", "review", "done"].includes(parent.status)
      )
        break;
      await delay(50);
    } while (Date.now() < expires);
    assert.equal(
      parent?.status,
      status,
      JSON.stringify({
        result: parent?.result,
        workers: workers.map(({ child, diagnostics }) => ({
          exit: child.exitCode,
          diagnostics,
        })),
      })
    );
    return { parent, tasks: snapshot.tasks };
  }

  return {
    apply,
    request,
    startWorker,
    waitFor,
    calls,
    projectId,
    project,
    temp,
    failReviewOnce: () => writeFileSync(failReview, ""),
  };
}

test(
  "saved intake is dispatched after the store closes and paired with its child results",
  { timeout: 20000 },
  async t => {
    const {
      apply,
      request,
      startWorker,
      waitFor,
      calls,
      projectId,
      project,
      temp,
    } = fixture(t);
    const manual = "仅手工登记的任务";
    apply("addTask", { projectId, agentId: "tl", title: manual });
    const payload = {
      projectId,
      id: randomUUID(),
      title: "提供可见反馈",
      description: "新增按钮，并提供可见反馈。",
    };
    const sensitiveDescription = "示例联系地址 example@example.invalid";
    const rejected = request("submitRequirement", {
      ...payload,
      id: randomUUID(),
      description: sensitiveDescription,
    });
    assert.ok(rejected.error);
    assert.doesNotMatch(rejected.error, /example@example\.invalid/);
    assert.ok(
      !JSON.stringify(apply("snapshot", { projectId })).includes(
        sensitiveDescription
      )
    );

    apply("submitRequirement", payload);
    apply("submitRequirement", payload);
    const duplicateClosed = startWorker(payload.id);
    const { parent, tasks } = await waitFor(payload.id, "review");
    assert.equal(parent.isRequirement, true);
    assert.equal(parent.result, summaryAnswer);
    assert.equal(parent.children.length, 2);
    const children = tasks.filter(task => task.parentId === parent.id);
    assert.deepEqual(
      new Set(children.map(child => child.id)),
      new Set(parent.children)
    );
    assert.deepEqual(
      Object.fromEntries(
        children.map(child => [child.agentId, [child.status, child.result]])
      ),
      {
        review: ["review", analysisAnswer],
        fullstack: ["review", fullstackAnswer],
      }
    );
    assert.equal(tasks.find(task => task.title === manual)?.status, "todo");

    await duplicateClosed;
    apply("submitRequirement", payload);
    const repeated = apply("snapshot", { projectId }).tasks.filter(
      task => task.id === payload.id
    );
    assert.equal(repeated.length, 1);
    assert.deepEqual(repeated[0].children, parent.children);
    assert.equal(repeated[0].status, "review");

    const recorded = calls();
    assert.equal(recorded.length, 4);
    const [planning, ...delegations] = recorded;
    const summary = delegations.pop();
    assert.match(planning.prompt, /AGENTDESK_PLAN/);
    assert.ok(planning.prompt.includes(payload.description));
    assert.match(summary.prompt, /AGENTDESK_SUMMARY/);
    assert.ok(summary.prompt.includes(analysisAnswer));
    assert.ok(summary.prompt.includes(fullstackAnswer));
    for (const call of [planning, summary]) {
      assert.equal(call.cli, "codex");
      assert.equal(call.args[call.args.indexOf("--model") + 1], "gpt-6.2-sol");
      assert.ok(call.args.includes('model_reasoning_effort="medium"'));
    }
    const review = delegations.find(call =>
      call.prompt.startsWith("AgentDesk / review")
    );
    assert.equal(review?.cli, "codex");
    assert.ok(review.args.includes("gpt-6.3-astra"));
    const fullstack = delegations.find(call =>
      call.prompt.startsWith("AgentDesk / fullstack")
    );
    assert.equal(fullstack?.cli, "claude");
    assert.ok(fullstack.args.includes("claude-opus-5-5"));
    assert.equal(fullstack.args[fullstack.args.indexOf("--tools") + 1], "");
    for (const call of recorded) {
      assert.ok(
        !call.args.some(
          arg =>
            arg.includes(payload.title) || arg.includes(payload.description)
        )
      );
      assert.ok(!call.prompt.includes(manual));
      assert.ok(!call.prompt.includes(sensitiveDescription));
      assert.ok(!call.prompt.includes(project));
      assert.match(basename(call.cwd), /^agentdesk-session-/);
      assert.ok(!relative(temp, call.cwd).startsWith(".."));
      if (call.cli === "codex") {
        assert.equal(
          call.args[call.args.indexOf("--sandbox") + 1],
          "read-only"
        );
        assert.ok(call.args.includes('web_search="disabled"'));
      }
    }
    const accepted = apply("updateTask", {
      projectId,
      taskId: parent.id,
      expectedAt: parent.updatedAt,
      status: "done",
    });
    assert.equal(
      accepted.tasks.find(task => task.id === parent.id)?.status,
      "done"
    );
    for (const id of parent.children)
      assert.equal(accepted.tasks.find(task => task.id === id)?.status, "done");
  }
);

test(
  "a clarification pauses dispatch and resumes with the saved answer",
  { timeout: 20000 },
  async t => {
    const { apply, request, waitFor, calls, projectId } = fixture(t);
    const id = randomUUID();
    apply("submitRequirement", {
      projectId,
      id,
      title: "需要确认权限",
      description: "为功能确定访问范围。",
    });
    const { parent: blocked } = await waitFor(id, "blocked");
    assert.ok(blocked.result.includes(question));
    assert.deepEqual(blocked.children, []);
    assert.equal(calls().length, 1);
    const retry = {
      projectId,
      taskId: id,
      expectedAt: blocked.updatedAt,
      message: clarification,
    };
    assert.ok(
      request("retryRequirement", {
        ...retry,
        expectedAt: "2020-01-01T00:00:00.000Z",
      }).error
    );
    apply("retryRequirement", retry);
    const { parent } = await waitFor(id, "review");
    assert.equal(parent.result, summaryAnswer);
    assert.equal(parent.children.length, 2);
    const recorded = calls();
    assert.equal(recorded.length, 5);
    assert.match(recorded[1].prompt, /AGENTDESK_PLAN/);
    assert.ok(recorded[1].prompt.includes(clarification));
  }
);

test(
  "invalid decomposition is rejected before any child is dispatched",
  { timeout: 20000 },
  async t => {
    const { apply, waitFor, calls, projectId } = fixture(t);
    const id = randomUUID();
    apply("submitRequirement", {
      projectId,
      id,
      title: "需要检查拆分",
      description: "检查拆分规则。",
    });
    const { parent, tasks } = await waitFor(id, "failed");
    assert.ok(parent.result);
    assert.deepEqual(parent.children, []);
    assert.ok(!tasks.some(task => task.parentId === id));
    const recorded = calls();
    assert.equal(recorded.length, 1);
    assert.match(recorded[0].prompt, /AGENTDESK_PLAN/);
  }
);

test(
  "retry preserves a successful child and reruns only the failed member",
  { timeout: 20000 },
  async t => {
    const { apply, waitFor, calls, projectId, failReviewOnce } = fixture(t);
    const id = randomUUID();
    failReviewOnce();
    apply("submitRequirement", {
      projectId,
      id,
      title: "检查交付重试",
      description: "核对需求和前端建议。",
    });
    const { parent: failed, tasks: initial } = await waitFor(id, "failed");
    const accepted = initial.find(
      task => task.parentId === id && task.agentId === "fullstack"
    );
    assert.equal(accepted?.result, fullstackAnswer);
    assert.equal(accepted.status, "review");
    assert.ok(
      initial.some(
        task =>
          task.parentId === id &&
          task.agentId === "review" &&
          task.status === "failed"
      )
    );

    apply("retryRequirement", {
      projectId,
      taskId: id,
      expectedAt: failed.updatedAt,
    });
    const { parent, tasks } = await waitFor(id, "review");
    assert.equal(parent.result, summaryAnswer);
    const reused = tasks.filter(
      task => task.parentId === id && task.agentId === "fullstack"
    );
    assert.deepEqual(
      reused.map(task => [task.id, task.result]),
      [[accepted.id, fullstackAnswer]]
    );
    assert.ok(
      tasks.some(
        task =>
          task.parentId === id &&
          task.agentId === "review" &&
          task.result === analysisAnswer
      )
    );
    const recorded = calls();
    assert.equal(
      recorded.filter(call => call.prompt.startsWith("AgentDesk / fullstack"))
        .length,
      1
    );
    assert.equal(
      recorded.filter(call => call.prompt.startsWith("AgentDesk / review"))
        .length,
      2
    );
  }
);

function calledRoles(calls) {
  return calls.map(({ prompt }) => /^AgentDesk \/ ([^。]+)/.exec(prompt)?.[1]);
}

test("TL returns analysis directly without child tasks or a summary call", async t => {
  const { apply, waitFor, calls, projectId } = fixture(t);
  const id = randomUUID();
  apply("submitRequirement", {
    projectId,
    id,
    title: "只列出验收条件",
    description: "分析反馈是否可见。",
  });
  const { parent, tasks } = await waitFor(id, "review");
  assert.equal(parent.result, analysisAnswer);
  assert.deepEqual(parent.children, []);
  assert.ok(!tasks.some(task => task.parentId === id));
  assert.deepEqual(calledRoles(calls()), ["tl"]);
});

test("architecture precedes implementation and review receives only frozen material", async t => {
  const { apply, waitFor, calls, projectId } = fixture(t);
  const id = randomUUID();
  apply("submitRequirement", {
    projectId,
    id,
    title: "跨模块反馈",
    description: "不应转发给成员的原始描述。",
  });
  const { parent } = await waitFor(id, "review");
  assert.equal(parent.result, summaryAnswer);
  const recorded = calls();
  assert.deepEqual(calledRoles(recorded), [
    "tl",
    "architect",
    "fullstack",
    "review",
    "tl",
  ]);
  const context = index =>
    JSON.parse(
      JSON.parse(
        recorded[index].prompt.match(/参考材料（JSON 字符串） (.+)/)[1]
      )
    );
  assert.equal(context(2).contract, contract);
  assert.deepEqual(context(3), {
    title: plan.tasks[0].title,
    brief: plan.tasks[0].brief,
    contract,
    artifacts: [{ role: "fullstack", text: fullstackAnswer }],
  });
});

for (const failRole of ["architect", "fullstack"]) {
  test("failure of " + failRole + " blocks downstream calls", async t => {
    const { apply, waitFor, calls, projectId } = fixture(t, failRole);
    const id = randomUUID();
    apply("submitRequirement", {
      projectId,
      id,
      title: "跨模块反馈",
      description: "检查前置失败。",
    });
    const { tasks } = await waitFor(id, "failed");
    assert.deepEqual(
      calledRoles(calls()),
      failRole === "architect"
        ? ["tl", "architect"]
        : ["tl", "architect", "fullstack"]
    );
    assert.deepEqual(
      Object.fromEntries(
        tasks
          .filter(task => task.parentId === id)
          .map(task => [task.agentId, task.status])
      ),
      {
        architect: failRole === "architect" ? "failed" : "review",
        fullstack: failRole === "architect" ? "blocked" : "failed",
        review: "blocked",
      }
    );
  });
}
