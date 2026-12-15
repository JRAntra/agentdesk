import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneRepo, cloneSource, displayRemote, inspectFolder } from "./repos.mjs";

test("accepts https and git@ remotes and refuses the rest", () => {
  assert.deepEqual(cloneSource("https://github.com/acme/shop.git"), {
    url: "https://github.com/acme/shop.git",
    host: "github.com",
    name: "shop",
    display: "github.com/acme/shop",
  });
  assert.equal(cloneSource("git@github.com:acme/shop.git").name, "shop");
  assert.equal(cloneSource("https://gitlab.com/group/sub/app").name, "app");
  for (const bad of [
    "https://user:token@github.com/acme/shop.git",
    "https://github.com/acme/shop.git?x=1",
    "http://github.com/acme/shop.git",
    "file:///tmp/repo",
    "/tmp/repo",
    "ext::sh -c touch% /tmp/pwned",
    "https://github.com/acme",
    "https://github.com/acme/../etc",
    "--upload-pack=touch /tmp/x",
    "https://localhost/acme/shop",
  ])
    assert.equal(cloneSource(bad), null, bad);
});

test("shows remotes without credentials", () => {
  assert.equal(displayRemote("https://x-token:secret@github.com/acme/shop.git"), "github.com/acme/shop");
  assert.equal(displayRemote("git@github.com:acme/shop.git"), "github.com/acme/shop");
});

test("inspects folders for a repository root", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "repos-")));
  const repo = join(home, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/a.js"), "1");
  const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/shop.git");
  git("add", ".");
  git("-c", "user.name=D", "-c", "user.email=d@x", "commit", "-qm", "init");
  const root = await inspectFolder(repo);
  assert.equal(root.root, true);
  assert.equal(root.branch, "main");
  assert.equal(root.remote, "github.com/acme/shop");
  const sub = await inspectFolder(join(repo, "src"));
  assert.deepEqual([sub.git, sub.root, sub.top], [true, false, repo]);
  mkdirSync(join(home, "plain"));
  assert.deepEqual(await inspectFolder(join(home, "plain")), { exists: true, path: join(home, "plain"), git: false, root: false });
  assert.deepEqual(await inspectFolder(join(home, "missing")), { exists: false });
  await assert.rejects(inspectFolder("relative/path"), /绝对路径/);
});

test("clones only into a new folder", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "clone-")));
  mkdirSync(join(home, "shop"));
  await assert.rejects(cloneRepo({ url: "file:///etc", parent: home }), /仓库地址/);
  await assert.rejects(cloneRepo({ url: "https://github.com/acme/shop.git", parent: home }), /同名文件夹/);
  await assert.rejects(cloneRepo({ url: "https://github.com/acme/shop.git", parent: home, folder: "../x" }), /文件夹名/);
  await assert.rejects(cloneRepo({ url: "https://github.com/acme/shop.git", parent: join(home, "nope") }), /保存位置/);
  assert.equal(existsSync(join(home, "x")), false);
});
