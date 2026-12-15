import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { routingKey } from "./catalog.mjs";

test("each CLI dispatch uses the saved provider profile and queued requests pin it", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desk profiles-")));
  const env = { ...process.env };
  process.env.HOME =
    process.env.AGENT_DESK_HOME =
    process.env.AGENT_DESK_SAMPLE_ROOT =
      root;
  const { apply, connect } = await import("./store.mjs");
  const { cliEnvironment } = await import("./accounts.mjs");
  const { delegate } = await import("./dispatch.mjs");
  const { readRoute } = await import("./routes.mjs");
  const { claim } = await import("./queue.mjs");
  t.after(() => {
    connect().close();
    for (const k of ["HOME", "AGENT_DESK_HOME", "AGENT_DESK_SAMPLE_ROOT"])
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    rmSync(root, { recursive: true, force: true });
  });
  const { project } = await apply("snapshot");
  const projectId = project.id;
  const bin = join(root, ".local/bin");
  mkdirSync(bin, { recursive: true });
  const profiles = {};
  const save = (agent, account) =>
    apply("saveAgent", {
      projectId,
      agent: { ...agent, account },
      syncDispatch: true,
      expectedRoute: routingKey(agent),
    });
  for (const [provider, role, command] of [
    ["codex", "tl", "codex"],
    ["claude", "architect", "claude"],
    ["gemini", "ux", "agy"],
  ]) {
    const member = project.agents.find((a) => a.id === role);
    const { id } = await apply("addAccount", { provider, label: "Work " + role });
    assert(
      (await apply("listAccounts")).some((a) => a.id === id && a.provider === provider),
    );
    if (role !== "tl") await assert.rejects(save(member, profiles.tl));
    profiles[role] = id;
    await save(member, id);
    const route = readRoute(root, role);
    assert.equal(route.account, id);
    const expected = await cliEnvironment(id, provider);
    const original = await cliEnvironment("default", provider);
    assert.notDeepEqual(expected, original);
    const output = {
      claude: [{ result: "ok", modelUsage: { [route.model]: {} } }],
      gemini: [{ event: "result", result: { status: "SUCCESS", response: "ok" } }],
      codex: [
        { type: "item.completed", item: { type: "agent_message", text: "ok" } },
        { type: "turn.completed" },
      ],
    }[provider];
    writeFileSync(
      join(bin, command),
      `#!/usr/bin/env node
const expected = ${JSON.stringify(expected)};
for (const [key, value] of Object.entries(expected))
  if (process.env[key] !== value) process.exit(42);
process.stdin.resume();
process.stdin.on("end", () => console.log(${JSON.stringify(output.map((o) => JSON.stringify(o)).join("\n"))}));
`,
      { mode: 0o700 },
    );
    // Never fall through to an installed vendor executable.
    assert.equal(
      expected.PATH.split(":").find((dir) => existsSync(join(dir, command))),
      bin,
    );
    const send = (expectedAccount) =>
      delegate(
        root,
        { role, task: "check", expectedProvider: provider, expectedAccount },
        undefined,
        { record() {} },
      );
    assert.equal((await send("default")).error, "account_changed");
    const result = await send(id);
    assert.equal(result.error, undefined);
    assert.equal(result.answer, "ok");
  }
  const id = randomUUID();
  await apply(
    "submitRequirement",
    { projectId, id, title: "Check profiles" },
    { kick() {} },
  );
  const current = (await apply("snapshot")).project.agents.find((a) => a.id === "tl");
  await save(current, "default");
  const job = claim(projectId, id);
  for (const [role, profile] of Object.entries(profiles))
    assert.equal(job.accounts[role], profile);
  const rejected = await delegate(root, {
    role: "tl",
    task: "check",
    expectedProvider: "codex",
    expectedAccount: job.accounts.tl,
  });
  assert.equal(rejected.error, "account_changed");

  // An MCP client that read the route before the change must also stop.
  const client = new Client({ name: "profile-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("./mcp.mjs", import.meta.url)), "--project", root],
        env: { HOME: root, AGENT_DESK_HOME: root },
      }),
    );
    const response = await client.callTool({
      name: "agentdesk_delegate",
      arguments: {
        role: "tl",
        expectedProvider: "codex",
        expectedAccount: job.accounts.tl,
        task: "test stale account",
      },
    });
    assert.equal(response.isError, true);
    assert.equal(JSON.parse(response.content[0].text).error, "account_changed");
  } finally {
    await client.close();
  }
});
