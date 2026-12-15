import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  appendFileSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

test("local desk isolates projects, merges events and persists manual decisions", async t => {
  const home = mkdtempSync(join(tmpdir(), "desk-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  process.env.AGENT_DESK_HOME = home;
  delete process.env.AGENT_DESK_SAMPLE_ROOT;
  const { apply } = await import("./store.mjs");
  assert.equal((await apply("snapshot")).project, null);
  await assert.rejects(apply("addProject", { name: "x", path: "." }));
  const { project } = await apply("addProject", { name: "A", path: home });
  const projectId = project.id;
  assert.ok(project.agents.some(a => a.id === "fullstack"));
  const alias = join(home, "alias");
  symlinkSync(home, alias);
  await assert.rejects(apply("addProject", { name: "B", path: alias }));
  const path = join(home, "events");
  mkdirSync(path);
  const second = (
    await apply("addProject", { name: "B", path, template: "empty" })
  ).project.id;
  const agent = { id: "local", name: "Local", model: "m", provider: "p" };
  await apply("saveAgent", { projectId: second, agent });
  const saved = await apply("saveAgent", {
    projectId: second,
    agent: { ...agent, name: "New" },
  });
  assert.equal(saved.project.agents.length, 1);
  assert.equal(saved.project.agents[0].name, "New");
  const task = (
    await apply("addTask", {
      projectId: second,
      agentId: "local",
      title: "test",
    })
  ).tasks[0];
  assert.equal(task.status, "todo");
  await assert.rejects(
    apply("updateTask", { projectId, taskId: task.id, status: "done" })
  );
  for (const id of ["bad id", "x".repeat(121), " x"])
    await assert.rejects(
      apply("saveAgent", { projectId, agent: { ...agent, id } })
    );
  const copyPath = join(home, "copy");
  mkdirSync(copyPath);
  const copy = await apply("addProject", {
    name: "copy",
    path: copyPath,
    template: "copy",
    projectId: second,
  });
  assert.deepEqual(copy.project.agents, saved.project.agents);
  assert.deepEqual(copy.tasks, []);
  await apply("saveAgent", { projectId: copy.project.id, agent });
  assert.equal(
    (await apply("snapshot", { projectId: second })).project.agents[0].name,
    "New"
  );
  await assert.rejects(apply("pending"));
  assert.deepEqual(await apply("pending", { projectId: second }), [
    {
      id: task.id,
      title: "test",
      description: "",
      agentId: "local",
      updatedAt: task.updatedAt,
    },
  ]);
  const file = join(path, projectId + ".jsonl");
  const event = {
    id: "auto",
    title: "QA",
    source: "bridge",
    agentId: "qa",
    provider: "Google",
    model: "real",
    status: "review",
    at: "2020-01-02T00:00:00Z",
    tokens: 42,
    private: "hidden",
  };
  appendFileSync(
    file,
    [
      JSON.stringify(event),
      "bad",
      JSON.stringify({
        ...event,
        status: "running",
        at: "2020-01-01T00:00:00Z",
      }),
      "",
    ].join("\n")
  );
  const snapshot = await apply("snapshot", { projectId });
  assert.equal(snapshot.tasks[0].status, "review");
  assert.equal(snapshot.tasks[0].events[1].tokens, 42);
  assert.ok(!JSON.stringify(snapshot).includes("hidden"));
  const update = {
    projectId,
    taskId: "auto",
    status: "done",
    message: "ok",
    expectedAt: snapshot.tasks[0].updatedAt,
    agentId: "tl",
  };
  const revised = (await apply("updateTask", update)).tasks[0];
  assert.equal(revised.model, undefined);
  assert.equal(revised.events[1].agentId, "qa");
  assert.equal(revised.events[1].provider, "Google");
  assert.equal(revised.events[1].model, "real");
  assert.equal(revised.events[2].source, "manual");
  assert.equal(revised.events[2].model, undefined);
  assert.equal(revised.events[2].agentId, "tl");
  await assert.rejects(apply("updateTask", update), /刷新/);
  assert.deepEqual(await apply("pending", { projectId }), []);
  const pendingCli = root => {
    const response = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./store.mjs", import.meta.url))],
      {
        env: {
          ...process.env,
          AGENT_DESK_HOME: root,
          AGENT_DESK_SAMPLE_ROOT: home,
        },
        input: JSON.stringify({
          id: 3,
          action: "pending",
          payload: { projectId: second },
        }),
        encoding: "utf8",
      }
    );
    assert.equal(response.status, 0, response.stderr);
    return JSON.parse(response.stdout);
  };
  const missing = join(home, "uninitialized");
  assert.match(pendingCli(missing).error, /数据库/);
  assert.equal(existsSync(missing), false);
  assert.deepEqual(
    pendingCli(home).result,
    await apply("pending", { projectId: second })
  );
  const requests = [
    "bad",
    JSON.stringify({ id: 1, action: "snapshot" }),
    JSON.stringify({
      id: 2,
      action: "snapshot",
      payload: { projectId: second },
    }),
  ];
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./store.mjs", import.meta.url))],
    { input: requests.join("\n"), encoding: "utf8" }
  );
  assert.equal(result.status, 0, result.stderr);
  const [bad, a, b] = result.stdout
    .trim()
    .split("\n")
    .map(line => JSON.parse(line));
  assert.ok(bad.error);
  assert.equal(a.result.tasks[0].events.length, 3);
  assert.equal(a.result.tasks[0].status, "done");
  assert.deepEqual(
    b.result.tasks.map(t => t.id),
    [task.id]
  );

  await t.test(
    "restarts keep completed work out of pending beyond 4 MiB and 4000 manual changes",
    async () => {
      const journal = join(path, second + ".jsonl");
      const done = {
        ...event,
        id: task.id,
        agentId: "local",
        title: "completed",
        status: "done",
        at: new Date(Date.parse(task.updatedAt) + 1).toISOString(),
      };
      appendFileSync(journal, JSON.stringify(done) + "\n");
      assert.deepEqual(pendingCli(home).result, []);
      const filler =
        JSON.stringify({ ...done, id: "noise", message: "测".repeat(330) }) +
        "\n";
      appendFileSync(journal, "x".repeat(150000) + "\n" + filler.repeat(4500));
      assert.deepEqual(pendingCli(home).result, []);
      const early = (
        await apply("addTask", {
          projectId: second,
          title: "early",
          agentId: "local",
        })
      ).tasks.find(t => t.title === "early");
      const db = new DatabaseSync(join(home, "desk.sqlite"));
      try {
        db.prepare(
          `WITH RECURSIVE series(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM series WHERE n<4001)
        INSERT INTO changes(project,task,data) SELECT ?,?,? FROM series`
        ).run(
          second,
          "bulk",
          JSON.stringify({ ...done, id: "bulk", source: "manual" })
        );
      } finally {
        db.close();
      }
      assert.deepEqual(
        pendingCli(home).result.map(item => item.id),
        [early.id]
      );
      const all = (await apply("snapshot", { projectId: second })).tasks;
      assert.deepEqual(
        all.find(item => item.id === task.id).events.map(e => e.title),
        ["test", "completed"]
      );
      assert.equal(all.find(item => item.id === "noise").events.length, 4500);
      assert.equal(all.find(item => item.id === "bulk").events.length, 4001);
    }
  );
});
