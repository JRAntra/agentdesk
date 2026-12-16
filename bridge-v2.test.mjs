import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
  cpSync,
} from "node:fs";
import {
  initialize,
  readBridge,
  publish,
  migrateBridge,
  readLimits,
  shareFlow,
  readSharedFlows,
} from "./bridge.mjs";
import { defaultAgents, upgradeV3, routeDefaults } from "./roles.mjs";
import { approvedRoute } from "./catalog.mjs";

function fixture(t) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "bridge2-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  initialize(path, "Example", defaultAgents);
  return { path, file: (...parts) => join(path, ".agentdesk", ...parts) };
}

test("v1 upgrade preserves custom accounts and tickets and never imports grants", (t) => {
  const { path, file } = fixture(t);
  const v1 = defaultAgents.filter(
    (a) => !["tester", "arbitrator", "summarizer"].includes(a.id)
  );
  const review = v1.find((a) => a.id === "review");
  const custom = {
    ...review,
    effort: "medium",
    account: "p-0123456789ab",
    name: "review override",
  };
  const local = v1.map((a) => (a === review ? custom : a));
  const migrated = upgradeV3(local);
  assert.equal(migrated.length, 10);
  assert.deepEqual(
    migrated.find((a) => a.id === "review"),
    custom
  );
  assert.deepEqual(upgradeV3(migrated), migrated);
  assert.deepEqual(upgradeV3([]), []);
  for (const a of migrated)
    assert.equal(approvedRoute(a, routeDefaults).effort, a.effort);
  const { bridge } = readBridge(path);
  writeFileSync(
    file("project.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: bridge.id,
      name: "Example",
      description: "",
    })
  );
  writeFileSync(
    file("team.json"),
    JSON.stringify({
      schemaVersion: 1,
      roles: local.map(({ id, name, description }) => ({ id, name, description })),
    })
  );
  for (const key of [
    "bugs",
    "requirements",
    "decisions",
    "checkpoints",
    "governance.yaml",
  ])
    rmSync(file(key), { recursive: true });
  publish(path, {
    id: "X",
    agentId: "tl",
    at: new Date().toISOString(),
    title: "Example",
    status: "todo",
  });
  const before = readBridge(path);
  assert.equal(before.bridge.schemaVersion, 1);
  assert.deepEqual(readSharedFlows(path), []);
  migrateBridge(path);
  migrateBridge(path);
  const after = readBridge(path);
  assert.equal(after.bridge.schemaVersion, 2);
  assert.equal(after.bridge.id, before.bridge.id);
  assert.deepEqual(after.tickets, before.tickets);
  assert.equal(after.bridge.roles.length, 10);
  assert.doesNotMatch(
    readFileSync(file("team.json"), "utf8"),
    /dispatchVersion|p-0123456789ab|provider/
  );
});

test("governance ceilings reject hidden grants, duplicates, invalid values and links", (t) => {
  const { path, file } = fixture(t);
  assert.deepEqual(readLimits(path), {});
  const config = file("governance.yaml");
  writeFileSync(config, "maxCalls: 18 # limited\nmaxUSD: 2.5\n");
  assert.deepEqual(readLimits(path), { maxCalls: 18, maxUSD: 2.5 });
  for (const invalid of [
    "level: 4",
    "maxCalls: 2\nmaxCalls: 3",
    "maxUSD: -1",
    "maxMinutes: 0",
    "maxCalls: 1.5",
    "maxCalls: &n 1",
  ]) {
    writeFileSync(config, invalid);
    assert.throws(() => readLimits(path));
  }
  rmSync(config);
  symlinkSync(file("project.json"), config);
  assert.throws(() => readLimits(path));
});

test("shared checkpoints expose only summaries, cannot cross projects or follow symlinks", (t) => {
  const { path, file } = fixture(t);
  const hidden = "sensitive details";
  const f = {
    id: "T-1",
    phase: "BLOCKED",
    title: "mail@example.com",
    tokens: 12345,
    account: hidden,
    reason: hidden,
    updatedAt: new Date().toISOString(),
    requirements: [{ version: 1, locked: true, acceptance: [hidden], brief: hidden }],
    bugs: [{ id: "BUG-1", status: "OPEN", evidence: hidden, retryCount: 1 }],
    decisions: [
      { id: "DEC-1", bugId: "BUG-1", decision: "FIX_REQUIRED", reason: hidden },
    ],
  };
  assert.throws(() => shareFlow(path, f, "other-project"));
  shareFlow(path, f);
  const [shared] = readSharedFlows(path);
  assert.equal(shared.shared, true);
  assert.equal(shared.requirements[0].acceptanceCount, 1);
  assert.equal(shared.decisions[0].decision, "FIX_REQUIRED");
  for (const part of ["requirements", "bugs", "decisions", "checkpoints"])
    assert.doesNotMatch(
      readFileSync(file(part, "T-1.json"), "utf8"),
      /sensitive details|mail@example|tokens|account/
    );
  const other = fixture(t);
  cpSync(file("checkpoints", "T-1.json"), other.file("checkpoints", "T-1.json"));
  assert.throws(() => readSharedFlows(other.path));
  assert.throws(() => shareFlow(path, { ...f, updatedAt: "2000-01-01" }));
  rmSync(file("bugs"), { recursive: true });
  symlinkSync(other.path, file("bugs"));
  assert.throws(() => shareFlow(path, f));
  assert.throws(() => readSharedFlows(path));
});
