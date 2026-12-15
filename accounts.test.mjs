import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { accountStatus, loginAccount } from "./accounts.mjs";
import { projectId } from "./events.mjs";
import { delegate } from "./dispatch.mjs";
import { readRoute } from "./routes.mjs";

test("Claude profiles stay isolated across status and simultaneous dispatch", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "desk profiles-")));
  const env = { ...process.env };
  t.after(async () => {
    for (const key of [
      "HOME",
      "AGENT_DESK_HOME",
      "CLAUDE_CONFIG_DIR",
      "ANTHROPIC_API_KEY",
    ]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    await rm(root, { recursive: true, force: true });
  });
  process.env.HOME = process.env.AGENT_DESK_HOME = root;
  process.env.CLAUDE_CONFIG_DIR = "/forbidden";
  process.env.ANTHROPIC_API_KEY = "forbidden";
  const bin = join(root, ".local/bin");
  await mkdir(bin, { recursive: true });
  for (const name of ["codex", "agy", "copilot", "opencode", "cursor-agent"])
    await writeFile(join(bin, name), "#!/bin/sh\nexit 2\n", { mode: 0o700 });
  const cli = join(bin, "claude");
  await writeFile(
    cli,
    `#!/bin/sh
test -z "$ANTHROPIC_API_KEY" || exit 2
case "$CLAUDE_CONFIG_DIR" in
  "") id=default ;;
  "$HOME/claude-secondary") id=secondary ;;
  *) exit 3 ;;
esac
if [ "$1" = auth ]; then
  if [ "$id" = default ]; then
    echo '{"loggedIn":true,"email":"secret@example.com"}'
  else
    echo '{"loggedIn":false}'
    exit 1
  fi
else
  echo '{"result":"'$id'","modelUsage":{"claude-opus-5-5":{}}}'
fi
`,
    { mode: 0o700 },
  );
  assert.deepEqual(
    (await accountStatus()).filter((a) => a.provider === "claude"),
    [
      {
        provider: "claude",
        identity: "s•••t@example.com",
        id: "default",
        loggedIn: true,
        label: "默认账号",
      },
      { provider: "claude", id: "secondary", loggedIn: false, label: "第二账号" },
    ],
  );
  await assert.rejects(loginAccount("secondary; anything"), /无效/);
  await assert.rejects(loginAccount(undefined), /无效/);
  const db = new DatabaseSync(join(root, "desk.sqlite"));
  db.exec("CREATE TABLE projects(id TEXT, path TEXT, agents TEXT)");
  const member = {
    provider: "Anthropic",
    model: "Claude Opus 5.5",
    effort: "high",
    dispatchVersion: 1,
  };
  db.prepare("INSERT INTO projects VALUES (?,?,?)").run(
    projectId(root),
    root,
    JSON.stringify([
      { ...member, id: "a" },
      { ...member, id: "b", account: "secondary" },
      { ...member, id: "c", account: "../" },
    ]),
  );
  db.close();
  assert.equal(readRoute(root, "a").account, undefined);
  assert.equal(readRoute(root, "b").account, "secondary");
  assert.throws(() => readRoute(root, "c"));
  const dispatch = (role, expectedAccount) =>
    delegate(
      root,
      { role, expectedProvider: "claude", expectedAccount, task: "test" },
      undefined,
      { record() {} },
    );
  assert.equal((await dispatch("b", "default")).error, "account_changed");
  assert.equal((await dispatch("a", "secondary")).error, "account_changed");
  const results = await Promise.all([dispatch("a"), dispatch("b", "secondary")]);
  assert.deepEqual(
    results.map((r) => r.answer),
    ["default", "secondary"],
  );
  assert.equal(process.env.CLAUDE_CONFIG_DIR, "/forbidden");
  await writeFile(cli, "#!/bin/sh\necho secret@example.com >&2\nexit 2\n");
  for (const result of (await accountStatus()).filter((a) => a.provider === "claude"))
    assert.equal(result.error, "无法查询登录状态");
  await rm(join(root, "claude-secondary"), { recursive: true });
  await symlink(root, join(root, "claude-secondary"));
  assert.equal((await dispatch("b")).error, "execution_failed");
});
