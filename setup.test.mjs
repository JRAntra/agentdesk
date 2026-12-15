import test from "node:test";
import assert from "node:assert/strict";
import { githubRepo, readWorkflow, plan, vet, validUrl } from "./setup.mjs";

const facts = (over = {}) => ({
  git: {
    root: true,
    commit: true,
    dirty: 0,
    branch: "main",
    repo: "acme/shop",
    files: [
      { path: "src/app.js", size: 4000 },
      { path: "src/ui/Button.js", size: 3000 },
      { path: "src/big.js", size: 19000 },
      { path: "test/app.test.js", size: 1000 },
    ],
    scripts: { test: "node --test", build: "node build.mjs" },
    dependencies: 0,
    workflows: [
      { file: "deploy.yml", deploy: true, push: true, main: true, url: "https://staging.acme.dev" },
    ],
    ...over.git,
  },
  team: { fullstack: true, review: true, tl: true, ...over.team },
  docker: { installed: true, running: true, image: true, custom: false, ...over.docker },
  gh: { installed: true, auth: true, brew: true, ...over.gh },
  github: {
    reachable: true,
    push: true,
    admin: true,
    autoMerge: true,
    squash: true,
    defaultBranch: "main",
    protection: { admins: true, checks: 1 },
    checks: ["test"],
    prChecks: true,
    ...over.github,
  },
  mac: true,
});
const state = (steps) => Object.fromEntries(steps.map((s) => [s.id, s.state + (s.action ? ":" + s.action : "")]));

test("reads GitHub remotes and ignores other hosts", () => {
  assert.equal(githubRepo("https://github.com/acme/shop.git"), "acme/shop");
  assert.equal(githubRepo("git@github.com:acme/shop"), "acme/shop");
  assert.equal(githubRepo("https://gitlab.com/acme/shop.git"), "");
  assert.equal(githubRepo("https://github.com/acme/shop/../../x"), "");
});

test("detects a push-to-main deploy workflow and its staging URL", () => {
  const w = readWorkflow(
    "deploy.yml",
    "on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    environment:\n      url: https://staging.acme.dev\n"
  );
  assert.deepEqual(w, { file: "deploy.yml", deploy: true, push: true, main: true, url: "https://staging.acme.dev" });
  assert.equal(readWorkflow("p.yml", "on: push\njobs:\n  deploy:\n    environment:\n      url: https://prod.acme.dev\n").url, "");
  assert.equal(readWorkflow("ci.yml", "on: [pull_request]\njobs:\n  test:\n").deploy, false);
});

test("plans only the steps a level needs", () => {
  assert.deepEqual(Object.keys(state(plan(1, facts()))), ["git"]);
  assert.deepEqual(Object.keys(state(plan(3, facts()))), ["git", "team", "docker", "script"]);
  assert.deepEqual(Object.keys(state(plan(5, facts()))), [
    "git", "team", "docker", "script", "gh", "repo", "automerge", "protection", "workflow",
  ]);
  assert.ok(plan(5, facts()).every((s) => s.state === "ok"));
});

test("offers fixed actions only where the checks allow them", () => {
  assert.equal(state(plan(3, facts({ docker: { running: false } }))).docker, "todo:startDocker");
  assert.equal(state(plan(3, facts({ docker: { image: false } }))).docker, "todo:pullImage");
  assert.equal(state(plan(3, facts({ docker: { installed: false, running: false } }))).docker, "todo:openDocker");
  assert.equal(state(plan(4, facts({ gh: { installed: false } }))).gh, "todo:installGh");
  assert.equal(state(plan(4, facts({ gh: { auth: false } }))).gh, "todo:ghLogin");
  assert.equal(state(plan(5, facts({ github: { autoMerge: false } }))).automerge, "todo:enableAutoMerge");
  // Without admin rights the repository settings stay manual.
  assert.equal(state(plan(5, facts({ github: { autoMerge: false, admin: false } }))).automerge, "manual");
  assert.equal(state(plan(5, facts({ github: { protection: null } }))).protection, "todo:protectMain");
  assert.equal(state(plan(5, facts({ github: { protection: { admins: false, checks: 1 } } }))).protection, "todo:enforceAdmins");
  // Never replace an existing rule set, and never require checks that do not run on PRs.
  assert.equal(state(plan(5, facts({ github: { protection: { admins: true, checks: 0 } } }))).protection, "manual");
  assert.equal(state(plan(5, facts({ github: { protection: null, checks: [] } }))).protection, "manual");
  assert.equal(state(plan(2, facts({ team: { review: false } }))).team, "manual");
  assert.equal(state(plan(5, facts({ git: { workflows: [] } }))).workflow, "manual");
});

test("keeps only model values that the checks confirm", () => {
  const raw = {
    summary: "可以开始",
    explain: { docker: "需要容器", "bad key": "x" },
    values: {
      paths: ["src/", "/etc", "missing", "node_modules", "src"],
      files: ["src/app.js", "src/big.js", "src/ui/Button.js", "test/app.test.js", "src/nope.js"],
      test: "test",
      workflow: "deploy.yml",
      verifyUrl: "https://evil.example.com",
    },
  };
  const out = vet(5, facts(), raw);
  assert.deepEqual(out.values.paths, ["src"]);
  // Over budget and out-of-scope files are dropped.
  assert.deepEqual(out.values.files, ["src/app.js", "src/ui/Button.js"]);
  assert.equal(out.values.test, "test");
  assert.equal(out.values.repo, "acme/shop");
  assert.equal(out.values.base, "main");
  assert.equal(out.values.workflow, "deploy.yml");
  // A made-up address is replaced by the one found in the workflow.
  assert.equal(out.values.verifyUrl, "https://staging.acme.dev");
  assert.deepEqual(Object.keys(out.explain), ["docker"]);
  assert.deepEqual(out.issues, []);
});

test("reports what is missing instead of guessing", () => {
  const out = vet(5, facts({ git: { workflows: [] } }), { values: { paths: ["lib"], test: "deploy" } });
  assert.deepEqual(out.values.paths, []);
  assert.equal(out.values.test, "");
  assert.equal(out.values.workflow, "");
  assert.equal(out.issues.length, 3);
  assert.deepEqual(vet(2, facts(), null).values.files, []);
});

test("accepts only public https staging addresses", () => {
  assert.ok(validUrl("https://staging.acme.dev/health"));
  for (const bad of ["http://staging.acme.dev", "https://prod.acme.dev", "https://localhost", "https://a.dev/?t=1", "https://u:p@a.dev"])
    assert.equal(validUrl(bad), false, bad);
});

test("builds a dependency image only when it can work", () => {
  const deps = (git, docker = {}) =>
    state(plan(3, facts({ git: { dependencies: 7, lockfile: "package-lock.json", depsHash: "0123456789ab", ...git }, docker })));
  assert.equal(deps({}, { project: { name: "agentdesk-test/x:0123456789ab", present: false } }).deps, "todo:buildImage");
  assert.equal(deps({}, { project: { name: "agentdesk-test/x:0123456789ab", present: true } }).deps, "ok");
  // No lockfile, a monorepo or Docker not ready stays manual.
  assert.equal(deps({ lockfile: "" }, { project: undefined }).deps, "manual");
  assert.equal(deps({ workspaces: true }, { project: { name: "n", present: false } }).deps, "manual");
  assert.equal(deps({}, { running: false, project: undefined }).deps, "manual");
  // A machine-wide image set by the maintainer is respected.
  assert.equal(deps({}, { custom: true }).deps, "ok");
  assert.equal(state(plan(3, facts())).deps, undefined);
});

test("saves the dependency image only once it exists", () => {
  const withDeps = (present) =>
    facts({ git: { dependencies: 7, lockfile: "package-lock.json" }, docker: { project: { name: "agentdesk-test/0123456789abcdef0123:0123456789ab", present } } });
  const raw = { values: { paths: ["src"], files: ["src/app.js"], test: "test" } };
  assert.equal(vet(3, withDeps(true), raw).values.image, "agentdesk-test/0123456789abcdef0123:0123456789ab");
  const missing = vet(3, withDeps(false), raw);
  assert.equal(missing.values.image, "");
  assert.equal(missing.issues.length, 1);
  assert.equal(vet(2, withDeps(true), raw).values.image, "");
});

test("the policy accepts only AgentDesk-built test images", async () => {
  const { validate } = await import("./policy.mjs");
  const base = { level: 0, paused: false };
  assert.equal(validate({ ...base, image: "agentdesk-test/0123456789abcdef0123:0123456789ab" }).image, "agentdesk-test/0123456789abcdef0123:0123456789ab");
  assert.equal(validate(base).image, "");
  for (const image of ["node:22", "evil/agentdesk-test:latest", "agentdesk-test/0123456789abcdef0123:latest"])
    assert.throws(() => validate({ ...base, image }), /测试镜像无效/, image);
});
