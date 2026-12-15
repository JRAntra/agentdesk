import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { platforms } from "./catalog.mjs";
import {
  addAccount,
  assertAccount,
  cliEnvironment,
  listAccounts,
  accountStatus,
} from "./accounts.mjs";

test(
  "Terminal waits for Return and launches only the selected CLI with a private profile",
  { timeout: 30000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ad login-"));
    const before = { ...process.env };
    process.env.HOME = process.env.AGENT_DESK_HOME = root;
    t.after(() => {
      for (const k of ["HOME", "AGENT_DESK_HOME"])
        if (before[k]) process.env[k] = before[k];
        else delete process.env[k];
      rmSync(root, { recursive: true, force: true });
    });
    const bin = join(root, ".local/bin");
    mkdirSync(bin, { recursive: true });
    for (const { id: provider, command } of platforms) {
      const [exe, ...args] = command.split(" ");
      const one = addAccount({ provider, label: "测试 (1)" });
      const two = addAccount({ provider });
      assert.notDeepEqual(
        await cliEnvironment(one.id, provider),
        await cliEnvironment(two.id, provider),
      );
      assert.throws(() =>
        assertAccount(one.id, provider === "claude" ? "codex" : "claude"),
      );
      assert.throws(() => addAccount({ provider, label: one.label }));
      const marker = join(root, provider + ".txt");
      writeFileSync(
        join(bin, exe),
        '#!/bin/sh\nprintf "%s\\n" "$*" "$HOME" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR" > "' +
          marker +
          '"\n',
        { mode: 0o700 },
      );
      const child = spawn(process.execPath, ["login.mjs", provider, one.id], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      const exit = once(child, "close");
      let out = "";
      for await (const b of child.stdout) {
        out += b;
        if (out.includes("按回车") && !child.stdin.writableEnded) {
          assert.ok(out.includes("$ " + command));
          assert.ok(!existsSync(marker));
          child.stdin.end("\n");
        }
      }
      assert.equal((await exit)[0], 0);
      const result = readFileSync(marker, "utf8").split("\n");
      assert.equal(result[0], args.join(" "));
      assert.ok(result.some((s) => s.includes(one.id)));
    }
    assert.ok(listAccounts().length >= platforms.length * 3);
    assert.throws(() => addAccount({ provider: "../bad" }));
    assert.throws(() => addAccount({ provider: "codex", label: "a\nb" }));
  },
);

test("Terminal launcher never echoes a long PATH or runs login before Return", {timeout:10000}, async t => {
  const { prepareLogin } = await import("./accounts.mjs");
  const root = mkdtempSync(join(tmpdir(), "desk's test-"));
  const old = {...process.env};
  t.after(() => {
    for (const k of ["HOME","AGENT_DESK_HOME","PATH"]) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
    rmSync(root,{recursive:true,force:true});
  });
  process.env.HOME = process.env.AGENT_DESK_HOME = root;
  process.env.PATH = "/long secret path:".repeat(400) + old.PATH;
  const bin = join(root, ".local/bin");
  mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin,"claude"),'#!/bin/sh\necho "ran $* $CLAUDE_CONFIG_DIR"\n',{mode:0o700});
  const file = await prepareLogin("secondary","claude");
  const child = spawn(file,[],{stdio:["pipe","pipe","pipe"]});
  const exit = once(child,"close");
  let out = "";
  for await (const chunk of child.stdout) {
    out += chunk;
    if (out.includes("按回车") && !child.stdin.writableEnded) {
      assert.match(out,/\$ claude auth login/);
      assert.doesNotMatch(out,/long secret path|env -i|ran auth/);
      assert.ok(!existsSync(file));
      child.stdin.end("\n");
    }
  }
  assert.equal((await exit)[0],0);
  assert.ok(out.includes("ran auth login "+join(root,"claude-secondary")));
});
