import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  linkSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { authorize, validate, within, safePath } from "./policy.mjs";
import {
  executeJob,
  writeChanges,
  sweepRuns,
  runsDir,
  ChangeRejected,
  testLog,
  excerptFile,
  focusTerms,
} from "./executor.mjs";
import { existsSync, readdirSync } from "node:fs";

const path = "src/demo.js";
const policy = {
  level: 3,
  paused: false,
  paths: ["src/", "src"],
  files: [path],
  test: "test:unit",
};
const staging = {
  ...policy,
  level: 5,
  repo: "example/sample",
  workflow: "deploy.yml",
  verifyUrl: "https://stage.example.org/",
};

test("policy limits activation, paths, test commands and staging scope", () => {
  assert.deepEqual(validate(policy, true).paths, ["src"]);
  assert.equal(validate(staging, true).base, "main");
  assert.throws(() => validate(policy, false));
  for (const p of [
    "../other",
    "/src/demo",
    "src/.env",
    "src/secret.pem",
    "src/package.json",
    "src/node_modules/x",
    "src\\..\\x",
  ])
    assert.equal(safePath(p), false);
  assert.equal(within("src2/demo", ["src"]), false);
  for (const change of [
    { level: 6 },
    { test: "test && run" },
    { files: ["outside"] },
    { workflow: "production.yml" },
    { base: "other" },
    { verifyUrl: "http://example.org" },
    { verifyUrl: "https://example.org/?key=x" },
  ])
    assert.throws(() => validate({ ...staging, ...change }, true));
});

test("permit requires independent roles and blocks stale or already started retries", () => {
  const saved = validate(policy, true);
  const prev = { revision: saved.revision, started: false };
  const db = {
    prepare: (sql) => ({
      get: () =>
        sql.includes("flows3")
          ? undefined
          : sql.includes("permits")
            ? prev
            : { policy: JSON.stringify(saved) },
      run: () => assert.fail("unexpected permit"),
    }),
  };
  const routes = {
    fullstack: { provider: "codex" },
    review: { provider: "codex" },
  };
  assert.throws(
    () => authorize(db, "p", "job", true, { fullstack: routes.fullstack }, false),
    /独立审查/,
  );
  prev.started = true;
  assert.throws(() => authorize(db, "p", "job", true, routes, true), /已进入/);
  prev.started = false;
  prev.revision = "stale";
  assert.throws(() => authorize(db, "p", "job", true, routes, true), /已变更/);
});

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-job-")));
  const old = process.env.AGENT_DESK_HOME;
  process.env.AGENT_DESK_HOME = join(root, "home");
  t.after(() => {
    if (old === undefined) delete process.env.AGENT_DESK_HOME;
    else process.env.AGENT_DESK_HOME = old;
    rmSync(root, { recursive: true, force: true });
  });
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@localhost",
        ...args,
      ],
      {
        cwd: repo,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    );
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, path), "original\n");
  symlinkSync("demo.js", join(repo, "src/link.js"));
  git("add", "src");
  git("commit", "-qm", "baseline");
  writeFileSync(join(repo, path), "uncommitted\n");
  return {
    repo,
    job: {
      id: "job",
      path: repo,
      title: "example",
      description: "change",
      messages: [],
    },
    policy: validate(policy, true),
    progress() {},
    guard() {},
    stage: (role) => role,
    finishStage() {},
  };
}

test("refuses symlinks, hardlinks, and overwrites outside provided context before writing", async (t) => {
  const { repo } = fixture(t);
  symlinkSync("..", join(repo, "src/alias"));
  linkSync(join(repo, path), join(repo, "src/hard"));
  writeFileSync(join(repo, "src/other"), "keep");
  for (const file of [
    "src/link.js",
    "src/alias/demo",
    "src/hard",
    path,
    "src/other",
    "src2/demo",
  ]) {
    await assert.rejects(
      writeChanges(repo, ["src"], [path], [{ path: file, content: "bad" }], new Set()),
      /链接|覆盖|授权/,
    );
  }
  assert.equal(readFileSync(join(repo, path), "utf8"), "uncommitted\n");
});

test("read-only analysis reads committed files and rejects a committed symlink", async (t) => {
  const options = fixture(t);
  options.policy.level = 1;
  options.ask = async (id, role, title, prompt, { context }) => {
    assert.equal(role, "tl");
    assert.deepEqual(context, [{ path, content: "original\n" }]);
    return "read only";
  };
  assert.equal(await executeJob(options), "read only");
  options.policy.files = ["src/link.js"];
  await assert.rejects(executeJob(options), /常规上下文/);
});

test("isolated clone repairs failed tests before independent review and TL approval", async (t) => {
  const options = fixture(t);
  const roles = [],
    tested = [];
  options.ask = async (id, role, title, prompt, data) => {
    roles.push(role);
    if (role === "tl") {
      if (!data.patch) return JSON.stringify({ brief: "change file" });
      assert.equal(data.evidence, "review passed");
      return JSON.stringify({ approved: true, summary: "accepted" });
    }
    if (role === "fullstack") {
      if (tested.length)
        assert.match(data.feedback, /未通过[\s\S]*AssertionError: expected fixed/);
      return JSON.stringify({
        files: [{ path, content: tested.length ? "fixed" : "broken" }],
      });
    }
    assert.equal(role, "review");
    assert.equal(data.test, "npm run test:unit passed in isolated container");
    assert.match(data.patch, /\+fixed/);
    assert.doesNotMatch(data.patch, /broken|uncommitted/);
    return JSON.stringify({ pass: true, evidence: "review passed" });
  };
  const report = await executeJob(options, {
    test: async (cwd, script) => {
      assert.notEqual(cwd, options.repo);
      assert.equal(script, "test:unit");
      tested.push(readFileSync(join(cwd, path), "utf8"));
      return tested.length === 2
        ? { ok: true, log: "" }
        : { ok: false, log: "AssertionError: expected fixed" };
    },
    deliver: () => assert.fail("no remote delivery"),
  });
  assert.match(report, /accepted/);
  // An L3 delivery is never pushed, so its copy stays for the owner to merge.
  const copy = /隔离副本 (\S+)/.exec(report)[1];
  assert.equal(existsSync(copy), true);
  assert.deepEqual(tested, ["broken", "fixed"]);
  assert.deepEqual(roles, ["tl", "fullstack", "fullstack", "review", "tl"]);
  assert.equal(readFileSync(join(options.repo, path), "utf8"), "uncommitted\n");
});

test("revocation during generation stops before test and review", async (t) => {
  const options = fixture(t);
  let revoked = false;
  options.guard = () => {
    if (revoked) throw new Error("revoked");
  };
  options.ask = async (id, role) => {
    if (role === "tl") return JSON.stringify({ brief: "change file" });
    revoked = true;
    return JSON.stringify({ files: [{ path, content: "blocked" }] });
  };
  await assert.rejects(
    executeJob(options, {
      test: () => assert.fail("must not test"),
      deliver: () => assert.fail("must not deliver"),
    }),
    /revoked/,
  );
  // A stopped run leaves no copy behind.
  assert.deepEqual(readdirSync(runsDir()), []);
});

test("an L4 delivery removes its copy once the branch is pushed", async (t) => {
  const options = fixture(t);
  options.policy.level = 4;
  options.policy.repo = "acme/shop";
  options.policy.base = "main";
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/shop.git"], {
    cwd: options.repo,
  });
  let delivered;
  options.ask = async (id, role, title, prompt, data) => {
    if (role === "tl")
      return JSON.stringify(
        data.patch ? { approved: true, summary: "accepted" } : { brief: "change file" },
      );
    if (role === "fullstack") return JSON.stringify({ files: [{ path, content: "fixed" }] });
    return JSON.stringify({ pass: true, evidence: "review passed" });
  };
  const report = await executeJob(options, {
    cloneFrom: options.repo,
    test: async () => true,
    deliver: async ({ cwd }) => {
      delivered = cwd;
      assert.equal(existsSync(cwd), true);
      return "pushed";
    },
  });
  assert.match(report, /pushed/);
  assert.doesNotMatch(report, /隔离副本/);
  assert.equal(existsSync(delivered), false);
  assert.deepEqual(readdirSync(runsDir()), []);
});

test("the sweep keeps referenced copies and waits for running jobs", async (t) => {
  fixture(t);
  for (const name of ["job-aaa", "job-bbb", "notes"])
    mkdirSync(join(runsDir(), name), { recursive: true });
  const kept = "隔离副本 " + join(runsDir(), "job-aaa") + "\n分支 agentdesk/x";
  assert.deepEqual(await sweepRuns([kept], true), []);
  assert.deepEqual(await sweepRuns([kept, null], false), ["job-bbb"]);
  assert.deepEqual(readdirSync(runsDir()).sort(), ["job-aaa", "notes"]);
});

test("edits replace exact text and every problem is reported by file before writing", async (t) => {
  const { repo } = fixture(t);
  const big = "header\n" + "x".repeat(30000) + "\nfunction a() {}\nfunction b() {}\n";
  writeFileSync(join(repo, "src/big.js"), big);
  const created = new Set();
  const written = await writeChanges(
    repo,
    ["src"],
    ["src/big.js"],
    [
      { path: "src/big.js", old: "function a() {}", new: "function a() { return 1; }" },
      { path: "src/big.js", old: "function b() {}", new: "function b() { return 2; }" },
      { path: "src/new.js", content: "export const n = 1;\n" },
    ],
    created,
  );
  assert.deepEqual(written.sort(), ["src/big.js", "src/new.js"]);
  assert.match(
    readFileSync(join(repo, "src/big.js"), "utf8"),
    /a\(\) \{ return 1; \}\nfunction b\(\) \{ return 2; \}/,
  );
  const before = readFileSync(join(repo, "src/big.js"), "utf8");
  const error = await writeChanges(
    repo,
    ["src"],
    ["src/big.js"],
    [
      { path: "src/big.js", old: "function", new: "fn" },
      { path: "src/big.js", old: "missing text", new: "x" },
      { path: "src/big.js", content: "rewrite" },
      { path: "app.test.js", content: "outside" },
      { path: "src/other.js", old: "a", new: "b" },
      { path: "src/new.js", old: "n = 1", new: "n = 2" },
    ],
    created,
  ).catch((e) => e);
  assert.ok(error instanceof ChangeRejected);
  const lines = error.message.split("\n");
  assert.equal(lines.length, 5);
  assert.match(lines[0], /^src\/big\.js：old 原文出现了 2 次/);
  assert.match(lines[1], /^src\/big\.js：找不到 old 原文/);
  assert.match(lines[2], /^src\/big\.js：文件较大，不能整体重写/);
  assert.match(lines[3], /^app\.test\.js：不在授权范围内/);
  assert.match(lines[4], /^src\/other\.js：文件不存在/);
  // Nothing from the rejected batch was written, not even the valid edit to src/new.js.
  assert.equal(readFileSync(join(repo, "src/big.js"), "utf8"), before);
  assert.equal(readFileSync(join(repo, "src/new.js"), "utf8"), "export const n = 1;\n");
});

test("the TL picks files to read and rejected changes go back to the developer", async (t) => {
  const options = fixture(t);
  const git = (...a) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@localhost", ...a], {
      cwd: options.repo,
      stdio: "ignore",
    });
  writeFileSync(join(options.repo, "src/extra.js"), "export const limit = 1;\n");
  writeFileSync(join(options.repo, "outside.js"), "nope\n");
  git("add", "-A");
  git("commit", "-qm", "more files");
  const seen = [];
  options.ask = async (id, role, title, prompt, data) => {
    if (role === "tl") {
      if (!data.patch) {
        assert.deepEqual(data.tree.map((f) => f.path).sort(), ["src/demo.js", "src/extra.js"]);
        return JSON.stringify({
          brief: "raise the limit",
          files: ["src/extra.js", "outside.js"],
        });
      }
      return JSON.stringify({ approved: true, summary: "accepted" });
    }
    if (role === "fullstack") {
      seen.push(data);
      if (seen.length === 1) {
        assert.deepEqual(
          data.context.map((f) => f.path),
          ["src/demo.js", "src/extra.js"],
        );
        assert.deepEqual(data.skipped, [{ path: "outside.js", reason: "不在授权范围内" }]);
        return JSON.stringify({
          edits: [{ path: "src/extra.js", old: "limit = 3", new: "limit = 2" }],
        });
      }
      assert.match(data.feedback, /src\/extra\.js：找不到 old 原文/);
      return JSON.stringify({
        edits: [{ path: "src/extra.js", old: "limit = 1", new: "limit = 2" }],
      });
    }
    assert.deepEqual(
      data.changed.map((f) => f.path),
      ["src/extra.js"],
    );
    return JSON.stringify({ pass: true, evidence: "review passed" });
  };
  const report = await executeJob(options, {
    test: async () => true,
    deliver: () => assert.fail("no delivery"),
  });
  assert.match(report, /accepted/);
  assert.equal(seen.length, 2);
  const copy = /隔离副本 (\S+)/.exec(report)[1];
  assert.equal(readFileSync(join(copy, "src/extra.js"), "utf8"), "export const limit = 2;\n");
});

test("a change that keeps breaking the rules stops with the file and reason", async (t) => {
  const options = fixture(t);
  options.ask = async (id, role) =>
    role === "tl"
      ? JSON.stringify({ brief: "add a test" })
      : JSON.stringify({ files: [{ path: "test/app.test.js", content: "x" }] });
  await assert.rejects(
    executeJob(options, { test: async () => true, deliver: () => assert.fail("no delivery") }),
    /变更多次不符合要求.*test\/app\.test\.js：不在授权范围内/s,
  );
});

test("review comments, TL rejections and bad replies go back to the developer", async (t) => {
  const options = fixture(t);
  const feedback = [];
  let reviews = 0,
    verdicts = 0;
  options.ask = async (id, role, title, prompt, data) => {
    if (role === "fullstack") {
      feedback.push(data.feedback);
      // Round 1 sends prose, so the developer is told to send JSON.
      if (feedback.length === 1) return "好的，我来修改。";
      return JSON.stringify({ files: [{ path, content: "round " + feedback.length }] });
    }
    if (role === "review") {
      reviews++;
      if (reviews === 1) return "not json";
      if (reviews === 2) return JSON.stringify({ pass: false, evidence: "缺少空值处理" });
      return JSON.stringify({ pass: true, evidence: "ok" });
    }
    if (!data.patch) return JSON.stringify({ brief: "change file" });
    verdicts++;
    return JSON.stringify(
      verdicts === 1
        ? { approved: false, summary: "没有满足验收条件 2" }
        : { approved: true, summary: "accepted" },
    );
  };
  const report = await executeJob(options, {
    test: async () => ({ ok: true, log: "" }),
    deliver: () => assert.fail(),
  });
  assert.match(report, /accepted/);
  assert.equal(feedback[0], undefined);
  assert.match(feedback[1], /不是有效的 JSON/);
  assert.match(feedback[2], /独立审查未通过[\s\S]*缺少空值处理/);
  assert.match(feedback[3], /TL 验收未通过[\s\S]*没有满足验收条件 2/);
  assert.equal(feedback.length, 4);
});

test("a run out of rounds names the last problem", async (t) => {
  const options = fixture(t);
  let rounds = 0;
  options.ask = async (id, role, title, prompt, data) => {
    if (role === "tl") return JSON.stringify({ brief: "change file" });
    rounds++;
    return JSON.stringify({ files: [{ path, content: "try " + rounds }] });
  };
  await assert.rejects(
    executeJob(options, {
      test: async () => ({
        ok: false,
        log: "TypeError: x is undefined\n    at sum (src/demo.js:1:9)",
      }),
      deliver: () => assert.fail(),
    }),
    /已自动修复 5 轮仍未通过[\s\S]*TypeError: x is undefined/,
  );
  assert.equal(rounds, 6);
});

test("test logs keep the tail and hide secret-looking lines", () => {
  const log = testLog(
    "\x1b[31mFAIL\x1b[0m src/a.test.js\napi_key=abcdefghijkl\n",
    "x".repeat(20) + "\nError: boom",
    60,
  );
  assert.match(log, /Error: boom$/);
  assert.doesNotMatch(log, /abcdefghijkl|\x1b/);
  assert.match(testLog("FAIL a\napi_key=abcdefghijkl"), /^FAIL a\n\[已隐去疑似敏感信息的一行\]$/);
});

import { DatabaseSync } from "node:sqlite";
import { verifyWorkspace } from "./executor.mjs";
import {
  initGovernance,
  activate,
  planFeature,
  getFlow,
  checkpoint,
  resumeTask,
} from "./governance.mjs";
import { validateCompletion, bugFingerprint } from "./quality.mjs";

function governed(t) {
  const opts = fixture(t);
  const { job, policy } = opts;
  Object.assign(job, {
    governance: true,
    projectId: "demo",
    token: "lease",
    revision: policy.revision,
  });
  mkdirSync(process.env.AGENT_DESK_HOME, { recursive: true });
  const db = new DatabaseSync(join(process.env.AGENT_DESK_HOME, "desk.sqlite"));
  initGovernance(db);
  db.exec("CREATE TABLE requirements(project,id,token,state,deadline)");
  db.prepare("INSERT INTO requirements VALUES (?,?,?,?,?)").run(
    job.projectId,
    job.id,
    job.token,
    "running",
    Date.now() + 180000,
  );
  const proj = { id: job.projectId, path: job.path };
  planFeature(db, proj, job.id, job.title, "feature", policy.level);
  const start = () => activate(db, proj.id, job.id, proj.path, job.title);
  start();
  db.close();
  const roles = [];
  let n = 0;
  opts.ask = async (id, role, title, prompt, data) => {
    roles.push(role);
    if (role === "tl")
      return JSON.stringify(
        data.patch
          ? { approved: true, summary: "accepted" }
          : { brief: "fix original", acceptance: ["matches"] },
      );
    if (role === "arbitrator")
      return JSON.stringify({ decision: "FIX_REQUIRED", reason: "one more" });
    if (role === "fullstack")
      return JSON.stringify({ files: [{ path, content: "fixed " + ++n }] });
    return JSON.stringify({ pass: true, evidence: "confirmed", suggestions: ["optional"] });
  };
  return {
    opts,
    roles,
    flow: getFlow(job),
    resume() {
      const next = new DatabaseSync(join(process.env.AGENT_DESK_HOME, "desk.sqlite"));
      try {
        checkpoint(next, proj.id, job.id, "failed", "interrupted");
        resumeTask(next, proj, job.id);
        activate(next, proj.id, job.id, proj.path, job.title);
      } finally {
        next.close();
      }
    },
  };
}

test("governed testing, review, non-blocking feedback and acceptance are pinned to the final tree", async (t) => {
  const { opts, roles, flow } = governed(t);
  let n = 0;
  await executeJob(opts, { test: async () => ++n > 1 });
  assert.deepEqual(roles, ["tl", "fullstack", "fullstack", "tester", "review", "tl"]);
  const data = flow.data();
  assert.equal(data.repairs, 1);
  assert.equal(data.bugs[0].status, "VERIFIED");
  assert.equal(data.delivery, "已验证");
  assert.equal(data.backlog[0].title, "optional");
  assert.equal(data.requirements[0].locked, true);
  assert.throws(() => validateCompletion(data, data.requiredGates, "other"));
  assert.throws(() =>
    validateCompletion({ ...data, gates: [] }, data.requiredGates, data.codeVersion),
  );
  assert.equal(verifyWorkspace(data), true);
  writeFileSync(join(data.workspace, path), "drift");
  assert.throws(() => verifyWorkspace(data), /变更/);
});

test("reworded reports merge, repeated failures arbitrate once then stop with the copy", async (t) => {
  const { opts, roles, flow } = governed(t);
  const f = { kind: "test", testId: "accept", component: "ui" };
  assert.equal(
    bugFingerprint({ ...f, evidence: "AssertionError: 10" }),
    bugFingerprint({ ...f, evidence: "unexpected AssertionError: 11" }),
  );
  let n = 0;
  await assert.rejects(
    executeJob(opts, { test: async () => ({ ok: false, log: "AssertionError: " + ++n }) }),
    /仲裁后/,
  );
  const data = flow.data();
  assert.equal(roles.filter((r) => r === "arbitrator").length, 1);
  assert.equal(data.decisions[0].decision, "FIX_REQUIRED");
  assert.equal(data.bugs.length, 1);
  assert.equal(data.repairs, 3);
  assert.equal(data.bugs[0].status, "OPEN");
  assert.ok(existsSync(data.workspace));
  assert.equal(data.delivery, "");
});

test("explicit checkpoint resume preserves the original locked scope, counters and workspace", async (t) => {
  const { opts, roles, flow, resume } = governed(t);
  let n = 0;
  await assert.rejects(
    executeJob(opts, {
      test: async () => {
        if (++n === 1) return false;
        throw Error("interrupted");
      },
    }),
    /interrupted/,
  );
  const before = flow.data();
  resume();
  await executeJob(opts, { test: async () => true });
  const data = flow.data();
  assert.equal(data.workspace, before.workspace);
  assert.deepEqual(data.requirements, before.requirements);
  assert.equal(data.repairs, before.repairs);
  assert.equal(roles.filter((r) => r === "tl").length, 2);
  assert.equal(data.delivery, "已验证");
});

test("a passing test on a changed workspace never permits final validation", async (t) => {
  const { opts, flow } = governed(t);
  await assert.rejects(
    executeJob(opts, {
      test: async (cwd) => {
        writeFileSync(join(cwd, path), "changed after test");
        return true;
      },
    }),
    /变更/,
  );
  assert.equal(flow.data().delivery, "");
});

test("failed GitHub delivery never claims a PR and keeps the exact commit for inspection", async (t) => {
  const { opts, flow } = governed(t);
  Object.assign(opts.policy, { level: 4, base: "main", repo: "acme/shop" });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/shop.git"], {
    cwd: opts.repo,
  });
  await assert.rejects(
    executeJob(opts, {
      cloneFrom: opts.repo,
      test: async () => true,
      deliver: async () => {
        throw Error("network");
      },
    }),
    /交付中断/,
  );
  const data = flow.data();
  assert.ok(data.sha);
  assert.equal(data.delivery, "");
  assert.ok(existsSync(data.workspace));
});

test("excerpts keep verbatim lines and mark every gap", () => {
  const lines = Array.from({ length: 400 }, (_, i) => "line " + i);
  lines[200] = "export function removeTask(id) {";
  const text = lines.join("\n");
  const part = excerptFile(text, ["removeTask"], 2000);
  assert.ok(part.length <= 2000);
  assert.match(part, /^line 0\n/);
  assert.ok(part.includes("line 199\nexport function removeTask(id) {\nline 201"));
  assert.match(part, /⋯ 省略第 \d+–\d+ 行 ⋯/);
  for (const l of part.split("\n")) assert.ok(l.startsWith("⋯") || lines.includes(l));
  assert.deepEqual(focusTerms("在任务看板删除 deleteTask 的 this 任务看板"), ["deleteTask", "在任务看板删除", "任务看板"]);
});

test("a file shown as an excerpt can only be edited, never rewritten whole", async (t) => {
  const { repo } = fixture(t);
  await assert.rejects(
    writeChanges(repo, ["src"], [path], [{ path, content: "all new" }], new Set(), new Set([path])),
    (e) => e instanceof ChangeRejected && /片段/.test(e.message),
  );
});

function commitFile(repo, file, content) {
  writeFileSync(join(repo, file), content);
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const args of [["add", file], ["commit", "-qm", "add " + file]])
    execFileSync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
      { cwd: repo, env },
    );
}
const bigFile = "src/big.js";
const bigText = [
  ...Array.from({ length: 1600 }, (_, i) => "// 任务看板填充说明文字第 " + i + " 行 const a = 1;"),
  "export function target() {",
  "  return 1;",
  "}",
  ...Array.from({ length: 1600 }, (_, i) => "// 末尾填充说明文字第 " + i + " 行 const b = 2;"),
].join("\n");

test("large files go to the developer as excerpts and exact edits still apply", async (t) => {
  const { opts, flow } = governed(t);
  commitFile(opts.job.path, bigFile, bigText);
  const steps = [];
  opts.progress = (text) => steps.push(text);
  let seen;
  opts.ask = async (id, role, title, prompt, data) => {
    if (role === "tl")
      return JSON.stringify(
        data.patch
          ? { approved: true, summary: "ok" }
          : { brief: "make target return 2", acceptance: ["returns 2"], files: [bigFile], focus: ["target"] },
      );
    if (role === "fullstack") {
      seen ??= { ...data.context.find((f) => f.path === bigFile) };
      return JSON.stringify({ edits: [{ path: bigFile, old: "  return 1;", new: "  return 2;" }] });
    }
    return JSON.stringify({ pass: true, evidence: "confirmed" });
  };
  await executeJob(opts, { test: async () => true });
  assert.equal(seen.excerpt, true);
  assert.ok(seen.content.length <= 40000 && seen.content.length < bigText.length / 2);
  assert.ok(seen.content.includes("export function target() {\n  return 1;"));
  assert.ok(steps.some((s) => /预计每轮开发与核验约 [\d,]+ Token/.test(s) && s.includes(bigFile)));
  const data = flow.data();
  assert.equal(data.delivery, "已验证");
  assert.ok(readFileSync(join(data.workspace, bigFile), "utf8").includes("  return 2;"));
});

test("a budget too small for one round stops before the developer is called", async (t) => {
  const { opts, roles } = governed(t);
  commitFile(opts.job.path, bigFile, bigText);
  const db = new DatabaseSync(join(process.env.AGENT_DESK_HOME, "desk.sqlite"));
  const row = db.prepare("SELECT json FROM flows3 WHERE id=?").get(opts.job.id);
  const f = JSON.parse(row.json);
  f.config.featureTokens = 12000;
  db.prepare("UPDATE flows3 SET json=? WHERE id=?").run(JSON.stringify(f), opts.job.id);
  db.close();
  const ask = opts.ask;
  opts.ask = async (id, role, title, prompt, data) =>
    role === "tl" && !data.patch
      ? JSON.stringify({ brief: "make target return 2", acceptance: ["returns 2"], files: [bigFile], focus: ["target"] })
      : ask(id, role, title, prompt, data);
  await assert.rejects(executeJob(opts, { test: async () => true }), /建议预算至少 [\d,]+ Token/);
  assert.deepEqual(roles, []);
});
