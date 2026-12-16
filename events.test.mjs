import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./events.mjs", import.meta.url));

test("CLI writes sanitized events for a canonical project path", async t => {
  const project = await mkdtemp(join(tmpdir(), "desk-event-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const home = join(project, "desk");
  const alias = join(project, "alias");
  await symlink(project, alias);
  const env = { ...process.env, AGENT_DESK_HOME: home };
  const run = (input, ...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      input,
      encoding: "utf8",
      cwd: project,
      env,
    });
  const data = {
    title: "Phase one",
    message: "  Started\nvalidation ",
    agentId: "custom.dev",
    status: "running",
    model: "codex",
    provider: "OpenAI",
    ignored: "extra",
  };
  const first = run(JSON.stringify(data), "--project", alias);
  assert.equal(first.status, 0, first.stderr);
  const { id } = JSON.parse(first.stdout);
  assert.ok(id);
  const update = run(
    JSON.stringify({ ...data, id, status: "done", tokens: 29 })
  );
  assert.equal(update.status, 0, update.stderr);
  const secret = "sk-proj-" + "q".repeat(20);
  const invalid = run(JSON.stringify({ ...data, message: secret }));
  assert.equal(invalid.status, 1);
  assert.ok(!invalid.stderr.includes(secret));
  assert.equal(run("not JSON").status, 1);
  assert.equal(run(JSON.stringify(data), "--bad").status, 1);

  const hash = createHash("sha256")
    .update(await realpath(project))
    .digest("hex")
    .slice(0, 20);
  const raw = await readFile(join(home, "events", hash + ".jsonl"), "utf8");
  const events = raw.trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    events.map(x => [x.id, x.status, x.tokens]),
    [
      [id, "running", undefined],
      [id, "done", 29],
    ]
  );
  assert.ok(
    events.every(
      x =>
        x.source === "report" &&
        x.message === "Started validation" &&
        new Date(x.at).toISOString() === x.at &&
        !Object.hasOwn(x, "ignored")
    )
  );
});

test("reports cannot overwrite local or imported automatic jobs", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { initialize, publish } = await import("./bridge.mjs");
  const { projectId, reportEvent } = await import("./events.mjs");
  const home = await realpath(await mkdtemp(join(tmpdir(), "desk-lock-")));
  const previous = process.env.AGENT_DESK_HOME;
  process.env.AGENT_DESK_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGENT_DESK_HOME;
    else process.env.AGENT_DESK_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const db = new DatabaseSync(join(home, "desk.sqlite"));
  db.exec("CREATE TABLE requirements(project TEXT,id TEXT)");
  db.prepare("INSERT INTO requirements VALUES(?,?)").run(projectId(home), "local");
  db.close();
  const report = { agentId: "tl", title: "Try", status: "done", message: "Complete" };
  const send = id => reportEvent({ ...report, id }, { projectPath: home });
  await assert.rejects(send("local"), /调度器/);
  initialize(home, "Example", []);
  for (const kind of ["requirement", "subtask"]) {
    publish(home, { ...report, id: kind, status: "running", at: new Date().toISOString() },
      { kind, parentId: kind === "subtask" ? "requirement" : undefined });
    await assert.rejects(send(kind), /调度器/);
    const ticket = JSON.parse(await readFile(join(home, ".agentdesk", "tickets", kind + ".json"), "utf8"));
    assert.equal(ticket.status, "running");
    assert.equal(ticket.events.length, 1);
  }
  await send("external");
  const journal = await readFile(join(home, "events", projectId(home) + ".jsonl"), "utf8");
  assert.equal(JSON.parse(journal).id, "external");
});
