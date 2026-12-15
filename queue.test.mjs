import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("recovery only requeues unclaimed work and fences expired workers", async t => {
  const home = mkdtempSync(join(tmpdir(), "desk-recovery-"));
  process.env.AGENT_DESK_HOME = home;
  process.env.AGENT_DESK_SAMPLE_ROOT = home;
  const { apply, connect } = await import("./store.mjs");
  const queue = await import("./queue.mjs");
  t.after(() => {
    connect().close();
    rmSync(home, { recursive: true, force: true });
  });
  const projectId = (await apply("snapshot")).project.id;
  const id = randomUUID();
  await apply(
    "submitRequirement",
    { projectId, id, title: "测试中断恢复" },
    { kick: () => {} }
  );
  assert.deepEqual(
    queue.recover().map(r => ({ ...r })),
    [{ projectId, id }]
  );
  const job = queue.claim(projectId, id);
  assert.equal(queue.claim(projectId, id), null);
  queue.startChildren(job, [
    { agentId: "review", title: "验收标准", brief: "列出验收标准" },
  ]);
  assert.deepEqual(queue.recover(), []);
  connect().prepare("UPDATE requirements SET deadline=1 WHERE id=?").run(id);
  assert.equal(queue.heartbeat(job), false);
  assert.deepEqual(queue.recover(), []);
  assert.throws(() => queue.finish(job, "review", "过期结果"));
  const { tasks } = await apply("snapshot");
  assert.deepEqual(
    tasks.map(t => t.status),
    ["failed", "failed"]
  );
  assert.equal(queue.claim(projectId, id), null);
});
