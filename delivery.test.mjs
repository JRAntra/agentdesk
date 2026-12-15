import test from "node:test";
import assert from "node:assert/strict";
import { deliver } from "./delivery.mjs";

function fixture() {
  const branch = "agentdesk/12345678-1234-4567-89ab-123456789abc";
  const sha = "a".repeat(40);
  const merged = "b".repeat(40);
  const repo = "example/widget";
  const policy = {
    level: 5,
    repo,
    base: "main",
    workflow: "deploy.yml",
    verifyUrl: "https://stage.example.com/",
  };
  const pr = {
    number: 3,
    node_id: "PR3",
    head: { sha, ref: branch, repo: { full_name: repo } },
    base: { ref: "main", repo: { full_name: repo } },
  };
  const protection = {
    enforce_admins: { enabled: true },
    required_status_checks: { contexts: ["ci"] },
  };
  const origin = `https://github.com/${repo}.git`;
  const replies = [
    origin,
    origin,
    sha,
    protection,
    "",
    pr,
    protection,
    { data: { enablePullRequestAutoMerge: { pullRequest: { id: "PR3" } } } },
    { ...pr, merged: true, merge_commit_sha: merged },
    {
      workflow_runs: [
        {
          id: 8,
          head_sha: merged,
          head_branch: "main",
          event: "push",
          path: ".github/workflows/deploy.yml",
          status: "completed",
          conclusion: "success",
        },
      ],
    },
    { jobs: [{ name: "deploy", conclusion: "success" }] },
  ];
  const calls = [];
  const args = { cwd: ".", branch, policy, sha, guard() {}, progress() {} };
  const mocks = {
    async run(tool, params) {
      calls.push([tool, ...params].join(" "));
      const value = replies.shift();
      if (value === undefined) throw new Error("unexpected");
      return { stdout: tool === "git" ? value : JSON.stringify(value) };
    },
    async wait() {
      throw new Error("poll timeout");
    },
    async request(url, options) {
      calls.push([url, options.redirect]);
      return { ok: true };
    },
  };
  return { args, mocks, replies, calls, run: () => deliver(args, mocks) };
}

test("L4 pins the commit, pushes without force and stops at the PR", async () => {
  const f = fixture();
  f.args.policy.level = 4;
  f.replies.splice(3, 1);
  assert.match(await f.run(), /https:\/\/github.com\/example\/widget\/pull\/3$/);
  assert.equal(f.calls.length, 5);
  assert.ok(
    f.calls[3].endsWith(`origin ${f.args.sha}:refs/heads/${f.args.branch}`)
  );
  assert.doesNotMatch(f.calls[3], /force/);
});

test("L5 waits for merge and deploy on the exact commit before smoke check", async () => {
  const f = fixture();
  f.replies.splice(8, 0, { ...f.replies[5], state: "open", auto_merge: {} });
  f.replies.splice(10, 0, { workflow_runs: [] });
  let polls = 0;
  f.mocks.wait = async () => {
    polls++;
  };
  assert.match(await f.run(), /actions\/runs\/8$/);
  assert.equal(polls, 2);
  assert.match(f.calls[7], /expectedHeadOid/);
  assert.match(f.calls[11], /head_sha=b{40}$/);
  assert.deepEqual(f.calls.at(-1), [f.args.policy.verifyUrl, "error"]);
});

test("unsafe targets, changed origins, missing checks, and revocation stop before push", async () => {
  for (const change of [
    f => (f.args.policy.workflow = "deploy-production.yml"),
    f => (f.args.policy.verifyUrl = "https://prod.example.com"),
    f => (f.args.policy.verifyUrl = "http://stage.example.com"),
    f => (f.args.policy.base = "other"),
    f => (f.args.branch = "main"),
    f => (f.replies[1] += ".evil"),
    f => (f.replies[2] = "c".repeat(40)),
    f => (f.replies[3].required_status_checks.contexts = []),
    f => (f.replies[3].enforce_admins.enabled = false),
    f =>
      (f.args.guard = () => {
        if (f.calls.length === 4) throw new Error("revoked");
      }),
    f => (f.args.signal = AbortSignal.abort()),
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.run());
    assert.ok(f.calls.length <= 4);
  }
});

test("wrong commit, failed workflow and skipped deploy never reach verification", async () => {
  for (const change of [
    f => (f.replies[8].head = { sha: "c".repeat(40) }),
    f => (f.replies[9].workflow_runs[0].head_sha = f.args.sha),
    f => (f.replies[9].workflow_runs[0].conclusion = "failure"),
    f => (f.replies[10].jobs[0].conclusion = "skipped"),
    f => (f.replies[10].jobs[0].name = "pre-deploy"),
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.run());
    assert.ok(f.calls.every(call => typeof call === "string"));
  }
});

test("errors do not expose CLI output or verification URLs", async () => {
  const f = fixture();
  f.mocks.run = async () => {
    throw new Error("secret");
  };
  await assert.rejects(f.run(), /^Error: git 交付操作失败或超时$/);
  const g = fixture();
  g.mocks.request = async () => {
    throw new Error("secret");
  };
  await assert.rejects(g.run(), /^Error: 预发布 HTTPS 验证失败$/);
});
