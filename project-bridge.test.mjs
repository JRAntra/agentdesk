import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const read = (path) => readFileSync(path, "utf8");
const json = (path) => JSON.parse(read(path));

test("portable AgentDesk projects", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bridge-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.AGENT_DESK_HOME = join(root, "desk");
  delete process.env.AGENT_DESK_SAMPLE_ROOT;
  const { apply } = await import("./store.mjs");
  const kicks = [];
  const run = (action, data) =>
    apply(action, data, { kick: (...args) => kicks.push(args) });

  await t.test(
    "Git clone and pull share project docs and ticket history without local grants",
    async () => {
      const a = join(root, "author");
      const b = join(root, "clone");
      mkdirSync(a);
      const git = (cwd, ...args) =>
        execFileSync(
          "git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=test@example.invalid",
            ...args,
          ],
          { cwd, stdio: "pipe" }
        );
      const commit = () => {
        git(a, "add", ".agentdesk");
        git(a, "commit", "-m", "sync");
      };
      git(a, "init");
      const { project } = await run("addProject", {
        path: a,
        name: "跨端项目",
      });
      const projectId = project.id;
      const dir = join(a, ".agentdesk");
      const manifest = json(join(dir, "project.json"));
      assert.equal(manifest.schemaVersion, 1);
      assert.ok(manifest.id);
      assert.equal(manifest.name, "跨端项目");
      assert.equal(typeof manifest.description, "string");
      assert.ok(json(join(dir, "team.json")));
      assert.ok(project.bridge.roles.length);
      const doc = readdirSync(join(dir, "docs")).find((name) => name.endsWith(".md"));
      assert.ok(doc);
      const saved = await run("saveAgent", {
        projectId,
        agent: {
          id: "fixture",
          name: "Fixture",
          provider: "Anthropic",
          model: "local",
          account: "secondary",
        },
      });
      assert.equal(
        saved.project.agents.find((a) => a.id === "fixture").account,
        "secondary"
      );
      const granted = await run("saveAutomation", {
        projectId,
        confirmed: true,
        automation: {
          level: 1,
          paused: false,
          paths: ["privateScope"],
          files: ["privateScope/local.md"],
        },
      });
      assert.equal(granted.project.automation.level, 1);
      const fields = {
        title: "跨端任务",
        agentId: "fullstack",
        description: "保留说明",
      };
      const [task] = (await run("addTask", { projectId, ...fields })).tasks;
      const ticket = join(dir, "tickets", task.id + ".json");
      const initial = json(ticket);
      for (const [key, value] of Object.entries({
        ...fields,
        schemaVersion: 1,
        id: task.id,
        status: "todo",
        updatedAt: task.updatedAt,
      }))
        assert.equal(initial[key], value);
      assert.ok(initial.events.length);
      commit();
      git(root, "clone", a, b);
      const clone = await run("addProject", {
        path: b,
        name: "Local fallback",
      });
      assert.notEqual(clone.project.id, projectId);
      assert.equal(clone.project.name, manifest.name);
      assert.equal(clone.project.bridge.id, manifest.id);
      assert.equal(clone.project.automation.level, 0);
      assert.ok(clone.project.agents.every((a) => a.account !== "secondary"));
      assert.deepEqual(
        clone.tasks.map((t) => [t.id, t.status]),
        [[task.id, "todo"]]
      );

      await run("updateTask", {
        projectId,
        taskId: task.id,
        expectedAt: task.updatedAt,
        status: "done",
        message: "已验收",
      });
      const final = json(ticket);
      assert.equal(final.status, "done");
      assert.ok(final.events.length > initial.events.length);
      assert.match(JSON.stringify(final.events), /已验收/);
      writeFileSync(join(dir, "docs", doc), "# 更新说明\n\n同步后的正文\n");
      commit();
      const exported = git(a, "show", "HEAD:.agentdesk/team.json").toString();
      assert.doesNotMatch(exported, /secondary|"account"/);
      for (const file of git(a, "ls-files", "-z", ".agentdesk")
        .toString()
        .split("\0")
        .filter(Boolean)) {
        const contents = read(join(a, file));
        assert.doesNotMatch(contents, /privateScope|secondary|"automation"\s*:/);
        assert.ok(!contents.includes(root));
      }
      const snapshot = () => run("snapshot", { projectId: clone.project.id });
      assert.equal((await snapshot()).tasks[0].status, "todo");
      git(b, "pull", "--ff-only");
      const pulled = await snapshot();
      assert.ok(
        pulled.project.bridge.documents.some(
          (d) => d.path.endsWith(doc) && d.title && d.content.includes("同步后的正文")
        )
      );
      assert.deepEqual(
        pulled.tasks.map((t) => [t.id, t.status]),
        [[task.id, "done"]]
      );
      assert.deepEqual((await snapshot()).tasks, pulled.tasks);
      assert.deepEqual(kicks, []);
    }
  );

  await t.test("malformed manifest stays untouched", async () => {
    const path = join(root, "broken");
    const dir = join(path, ".agentdesk");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "project.json");
    writeFileSync(file, "{broken");
    await assert.rejects(run("addProject", { path, name: "Broken" }));
    assert.equal(read(file), "{broken");
    assert.deepEqual(readdirSync(dir), ["project.json"]);
  });

  await t.test(
    "refuses a symlinked bridge without writing outside the project",
    async () => {
      const path = join(root, "linked");
      const outside = join(root, "outside");
      mkdirSync(path);
      mkdirSync(outside);
      symlinkSync(outside, join(path, ".agentdesk"), "dir");
      await assert.rejects(run("addProject", { path, name: "Linked" }));
      assert.deepEqual(readdirSync(outside), []);
    }
  );
});
