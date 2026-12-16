import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { EFFORTS, isEffort, optionalEffort } from "./effort.mjs";
import { approvedRoute } from "./catalog.mjs";
import { projectId } from "./events.mjs";
import { defaultAgents, upgradeRoster } from "./roles.mjs";

const intendedRoles = [
  ["fullstack", "Anthropic", "Claude Opus 5.5", "high"],
  ["refactor", "Anthropic", "Claude Opus 5.5", "high"],
  ["review", "OpenAI", "GPT-6.3 Astra", "high"],
];

const legacyAssignments = [
  ["frontend", "OpenAI", "GPT-6.2 Sol"],
  ["backend", "OpenAI", "GPT-6.3 Astra"],
  ["refactor", "OpenAI", "GPT-6.2 Sol"],
  ["ba", "Anthropic", "Claude Opus 5.5"],
  ["review", "Anthropic", "Claude Opus 5.5"],
];

const invalidEfforts = [null, 1, false, {}, [], "High", " high", "custom"];
const effortError = /effort/i;

function assignment(agents, role) {
  const { id, provider, model, effort } = agents.find((agent) => agent.id === role);
  return [id, provider, model, effort];
}

function isolatedDesk(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-effort-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "desk");
  const sample = join(root, "sample");
  const other = join(root, "other");
  for (const path of [home, sample, other]) mkdirSync(path);
  const env = {
    ...process.env,
    AGENT_DESK_HOME: home,
    AGENT_DESK_SAMPLE_ROOT: sample,
  };
  const run = (module, input, ...args) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL(module, import.meta.url)), ...args],
      { cwd: root, env, input: JSON.stringify(input), encoding: "utf8" }
    );
  const store = (action, payload) => {
    const child = run("./store.mjs", { action, payload });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  return {
    home,
    sample,
    other,
    store,
    report: (event) => run("./events.mjs", event, "--project", sample),
  };
}

test("effort values are exact and optional values do not acquire a default", () => {
  assert.ok(Object.isFrozen(EFFORTS));
  assert.deepEqual(EFFORTS, [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
  ]);
  for (const value of EFFORTS) {
    assert.equal(isEffort(value), true);
    assert.equal(optionalEffort(value), value);
  }
  for (const value of [undefined, ""]) {
    assert.equal(isEffort(value), false);
    assert.equal(optionalEffort(value), undefined);
  }
  for (const value of invalidEfforts) {
    assert.equal(isEffort(value), false);
    assert.throws(() => optionalEffort(value), TypeError);
  }
});

test("new Sample rosters use the requested model and effort per role", (t) => {
  const { store } = isolatedDesk(t);
  const { result, error } = store("snapshot");
  assert.equal(error, undefined);
  for (const agents of [defaultAgents, result.project.agents]) {
    assert.deepEqual(agents.map((agent) => agent.id).sort(), [
      "arbitrator",
      "architect",
      "content",
      "fullstack",
      "refactor",
      "review",
      "summarizer",
      "tester",
      "tl",
      "ux",
    ]);
  }
  for (const expected of intendedRoles) {
    assert.deepEqual(assignment(defaultAgents, expected[0]), expected);
    assert.deepEqual(assignment(result.project.agents, expected[0]), expected);
  }
});

test("roster upgrades preserve edited model assignments and their effort", () => {
  const edited = {
    id: "review",
    provider: "Anthropic",
    model: "Custom review model",
    effort: "xhigh",
  };
  assert.deepEqual(upgradeRoster([edited]), [edited]);
});

test("legacy Sample defaults migrate once while other projects and history remain intact", (t) => {
  const { home, sample, other, store } = isolatedDesk(t);
  const sampleId = projectId(sample);
  const otherId = projectId(other);
  const legacy = legacyAssignments.map(([id, provider, model]) => ({
    id,
    provider,
    model,
    name: id,
    description: "Existing role description",
    ...(id === "refactor" ? { effort: "max" } : {}),
  }));
  const custom = {
    id: "custom",
    name: "Custom member",
    description: "An edited assignment",
    provider: "OpenAI",
    model: "custom-model",
    effort: "ultra",
  };
  const existingAgents = [...legacy, custom];
  const history = {
    id: "old-task",
    title: "Earlier task",
    agentId: "frontend",
    status: "running",
    at: "2025-01-01T00:00:00.000Z",
    source: "bridge",
    provider: "OpenAI",
    model: "gpt-6.2-sol",
    message: "Earlier status",
  };
  const manualChange = JSON.stringify({
    ...history,
    status: "done",
    at: "2025-01-02T00:00:00.000Z",
    description: "Earlier task description",
    kind: "manual",
  });
  const journals = join(home, "events");
  mkdirSync(journals);
  const journal = join(journals, sampleId + ".jsonl");
  const originalLog = JSON.stringify(history) + "\n";
  appendFileSync(journal, originalLog);
  const db = new DatabaseSync(join(home, "desk.sqlite"));
  try {
    db.exec(`
      CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, path TEXT UNIQUE, agents TEXT);
      CREATE TABLE changes(project TEXT, task TEXT, data TEXT);
    `);
    const insertProject = db.prepare("INSERT INTO projects VALUES (?, ?, ?, ?)");
    insertProject.run(
      sampleId,
      "Sample renamed",
      sample,
      JSON.stringify(existingAgents)
    );
    insertProject.run(
      otherId,
      "Another project",
      other,
      JSON.stringify(existingAgents)
    );
    db.prepare("INSERT INTO changes VALUES (?, ?, ?)").run(
      sampleId,
      history.id,
      manualChange
    );

    const { result, error } = store("snapshot", { projectId: sampleId });
    assert.equal(error, undefined);
    assert.equal(result.project.name, "Sample renamed");
    for (const expected of intendedRoles) {
      const [id] = expected;
      const migrated =
        id === "refactor"
          ? [...expected.slice(0, 3), "max"]
          : id === "review"
            ? [...expected.slice(0, 3), "medium"]
            : expected;
      assert.deepEqual(assignment(result.project.agents, id), migrated);
      const role = result.project.agents.find((agent) => agent.id === id);
      const preset = defaultAgents.find((agent) => agent.id === id);
      assert.equal(role.name, preset.name);
      assert.equal(role.description, preset.description);
    }
    assert.deepEqual(
      result.project.agents.find((agent) => agent.id === "custom"),
      custom
    );
    assert.deepEqual(
      store("snapshot", { projectId: otherId }).result.project.agents,
      existingAgents
    );
    assert.equal(readFileSync(journal, "utf8"), originalLog);
    assert.equal(db.prepare("SELECT data FROM changes").get().data, manualChange);
    const [task] = result.tasks;
    assert.equal(task.id, history.id);
    assert.equal(task.agentId, history.agentId);
    assert.equal(task.status, "done");
    assert.equal(task.description, "Earlier task description");
    assert.deepEqual(
      task.events.map((event) => [
        event.source,
        event.model,
        event.effort,
        event.requestedEffort,
      ]),
      [
        ["bridge", history.model, undefined, undefined],
        ["manual", undefined, undefined, undefined],
      ]
    );

    const reverted = legacy.find((agent) => agent.id === "review");
    assert.equal(
      store("saveAgent", { projectId: sampleId, agent: reverted }).error,
      undefined
    );
    assert.deepEqual(
      store("snapshot", { projectId: sampleId }).result.project.agents.find(
        (agent) => agent.id === "review"
      ),
      reverted
    );
  } finally {
    db.close();
  }
});

test("reported and requested effort stay distinct from each other and the roster", (t) => {
  const { home, sample, store, report } = isolatedDesk(t);
  const id = projectId(sample);
  const snapshot = () => store("snapshot", { projectId: id });
  const baseline = snapshot();
  assert.equal(baseline.error, undefined);
  assert.equal(
    baseline.result.project.agents.find((agent) => agent.id === "fullstack").effort,
    "high"
  );

  const event = {
    id: "effort-task",
    title: "Check effort",
    agentId: "fullstack",
    status: "running",
    message: "Status update",
  };
  const writes = [
    { ...event, requestedEffort: "low" },
    { ...event, status: "review", requestedEffort: "low", effort: "xhigh" },
    { ...event, status: "done", requestedEffort: "", effort: "medium" },
  ];
  for (const row of writes) {
    const child = report(row);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(JSON.parse(child.stdout).id, event.id);
  }
  for (const field of ["effort", "requestedEffort"]) {
    for (const value of invalidEfforts) {
      const child = report({ ...event, [field]: value });
      assert.equal(child.status, 1, child.stderr);
      assert.match(child.stderr, effortError);
    }
  }
  const journal = join(home, "events", id + ".jsonl");
  const rawEvents = readFileSync(journal, "utf8").trim().split("\n").map(JSON.parse);
  const efforts = (rows) =>
    rows.map(({ status, requestedEffort, effort }) => [
      status,
      requestedEffort,
      effort,
    ]);
  const expected = [
    ["running", "low", undefined],
    ["review", "low", "xhigh"],
    ["done", undefined, "medium"],
  ];
  assert.deepEqual(efforts(rawEvents), expected);

  appendFileSync(
    journal,
    JSON.stringify({
      ...event,
      source: "bridge",
      status: "done",
      at: "2090-01-01T00:00:00.000Z",
      requestedEffort: "unknown",
      effort: null,
    }) + "\n"
  );
  const { result, error } = snapshot();
  assert.equal(error, undefined);
  assert.deepEqual(efforts(result.tasks[0].events), [
    ...expected,
    ["done", undefined, undefined],
  ]);

  const [agent] = result.project.agents;
  const save = (effort) =>
    store("saveAgent", { projectId: id, agent: { ...agent, effort } });
  assert.equal(save("persistent").error, undefined);
  assert.equal(snapshot().result.project.agents[0].effort, "persistent");
  for (const value of [null, "custom"]) assert.match(save(value).error, effortError);
  assert.equal(snapshot().result.project.agents[0].effort, "persistent");
  const cleared = save("");
  assert.equal(cleared.error, undefined);
  assert.equal(Object.hasOwn(snapshot().result.project.agents[0], "effort"), false);
});

test("version 2 Sample rosters keep the approved frontend route when merging roles", (t) => {
  const { home, sample, store } = isolatedDesk(t);
  const id = projectId(sample);
  const route = {
    provider: "OpenAI",
    model: "GPT-6.2 Sol",
    effort: "xhigh",
    dispatchVersion: 1,
  };
  const retained = defaultAgents.filter((agent) => agent.id !== "fullstack");
  const legacy = [
    ...retained,
    ...["ba", "frontend", "backend", "qa", "visual_qa"].map((id) => ({
      id,
      name: id,
      description: id,
      provider: "Anthropic",
      model: "Claude Opus 5.5",
      effort: "high",
      ...(id === "frontend" ? route : {}),
    })),
  ];
  const db = new DatabaseSync(join(home, "desk.sqlite"));
  try {
    db.exec(`
      CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, path TEXT UNIQUE, agents TEXT);
      CREATE TABLE roster_migrations(project TEXT, version INTEGER, PRIMARY KEY(project,version));
    `);
    db.prepare("INSERT INTO projects VALUES (?, ?, ?, ?)").run(
      id,
      "Sample",
      sample,
      JSON.stringify(legacy)
    );
    db.prepare("INSERT INTO roster_migrations VALUES (?, 2)").run(id);
    const snapshot = () => store("snapshot", { projectId: id }).result.project.agents;
    const migrated = snapshot();
    assert.deepEqual(
      migrated.map((a) => a.id).sort(),
      defaultAgents.map((a) => a.id).sort()
    );
    const fullstack = migrated.find((a) => a.id === "fullstack");
    for (const [key, value] of Object.entries(route))
      assert.equal(fullstack[key], value);
    assert.deepEqual(approvedRoute(fullstack, defaultAgents), {
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "xhigh",
    });
    assert.deepEqual(snapshot(), migrated);
  } finally {
    db.close();
  }
});
