// Executable specification for docs/next-version.md. No production imports or external effects.
// One confirmed feature, serial tickets, one Must on two platforms and one independent review.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const required = ["web", "mac", "review"];
const human = new Set(["confirm", "trial"]);
const terminal = new Set(["paused", "cancelled", "accepted"]);
function plan(steps = 40) {
  return {
    phase: "plan", revision: 0, left: steps, ticket: "T1", model: "A", session: 0, candidate: 0,
    history: [], events: [], seen: [], checks: {}, ready: {}, risks: [], backlog: []
  };
}
function route(f, policy) {
  if (typeof f?.key !== "string" || !f.key.trim()) return "unknown";
  if (f.kind === "idea" && !f.must && !f.harm && !f.level && !f.confirmed) return "backlog";
  if (f.confirmed !== true || !["P0", "P1", "P2", "P3"].includes(f.level)) return "unknown";
  if (f.must || f.harm || ["P0", "P1"].includes(f.level)) return "fix";
  if (f.level === "P3") return "defer";
  return f.limited === true && f.reversible === true && (policy === "fast" ||
    (policy === "balanced" && f.workaround === true && f.costExceedsBenefit === true)) ? "defer" : "fix";
}
function pause(s, why) {
  s.phase = "paused";
  s.reason = why;
}
function followup(s, type, ...keys) {
  // Keys represent normalized observations, independent of patch, ticket and prose.
  if (keys.some(key => s.seen.includes(key))) return pause(s, "recurrence");
  s.seen.push(...keys);
  s.ticket = type + s.history.length;
  s.phase = "decide";
}
function validPlan(tasks) {
  if (!Array.isArray(tasks) || !tasks.length) return false;
  const pending = new Map(), done = new Set();
  for (const task of tasks) {
    if (!task?.id || pending.has(task.id) || !Array.isArray(task.needs)) return false;
    pending.set(task.id, task.needs);
  }
  while (pending.size) {
    const count = pending.size;
    for (const [id, needs] of pending) {
      if (needs.every(key => done.has(key))) {
        pending.delete(id);
        done.add(id);
      }
    }
    if (pending.size === count) return false;
  }
  return true;
}
function close(s, verdict) {
  s.history.push({ ticket: s.ticket, candidate: s.candidate, verdict });
}
function gate(s) {
  return required.every(k => s.checks[k] === s.candidate) &&
    ["web", "mac"].every(k => s.ready[k] === s.candidate);
}
// Events are versioned. Each automatic step represents a bounded reservation and its result.
// A persisted in-flight reservation is reconciled separately below.
function update(s, e) {
  if (!e || terminal.has(s.phase) || e.revision !== s.revision || e.phase !== s.phase) return;
  if (e.cancel || e.revoked) {
    s.phase = "cancelled";
    return;
  }
  if (human.has(s.phase) && e.user !== true) return;
  if (s.phase === "trial" && e.target !== s.candidate) return;
  if (e.open && s.phase === "trial") return; // Opening a preview cannot sign it off.
  if (!human.has(s.phase)) {
    if (!Number.isSafeInteger(s.left) || s.left <= 0) return pause(s, "budget");
    s.left--;
  }
  s.events.push([s.ticket, s.phase, s.candidate]);
  s.revision++;
  if (e.timeout) {
    if (s.retry || e.safe !== true) return pause(s, "unresolved operation");
    s.retry = true;
    return;
  }
  s.retry = false;
  switch (s.phase) {
    case "plan":
      if (!validPlan(e.tasks) || e.executable !== true) return pause(s, "invalid plan");
      s.phase = "confirm";
      break;
    case "confirm":
      if (e.approve !== true) return pause(s, "no approval");
      s.phase = "decide";
      break;
    case "decide":
      if (e.exceedsScope || e.authorized !== true) return pause(s, "scope or permission");
      s.lock = s.model;
      s.phase = s.ticket.startsWith("V") ? "verify" : "freeze";
      break;
    case "freeze":
      if (e.independent !== true || e.covered !== true) return pause(s, "test contract");
      if (!s.session || s.lock !== s.activeModel || e.parallel || e.overflow) s.session++;
      s.activeModel = s.lock;
      s.phase = "develop";
      break;
    case "develop":
      if (e.selfFailure) {
        const key = "dev:" + e.selfFailure;
        if (s.seen.includes(key) || e.newBasis !== true) return pause(s, "no progress");
        s.seen.push(key);
        break;
      }
      if (e.sealed !== true || e.selfPassed !== true) return pause(s, "no sealed change");
      s.candidate++;
      s.checks = {};
      s.ready = {};
      s.phase = "verify";
      break;
    case "verify": {
      if (e.independent !== true || e.target !== s.candidate || !Array.isArray(e.results) ||
          !Array.isArray(e.findings) || e.unstable) return pause(s, "invalid evidence");
      const observed = new Set(), blockers = new Set();
      for (const row of e.results) {
        if (!required.includes(row?.key) || observed.has(row.key) || row.target !== s.candidate ||
            typeof row.pass !== "boolean") return pause(s, "bad result");
        observed.add(row.key);
        if (!row.pass) {
          if (s.checks[row.key] === s.candidate) return pause(s, "conflicting evidence");
          blockers.add(row.key);
        } else s.checks[row.key] = s.candidate;
      }
      for (const f of e.findings) {
        switch (route(f, "balanced")) {
          case "backlog": s.backlog.push(f.key); break;
          case "defer":
            if (typeof f.reason !== "string" || !f.reason.trim()) return pause(s, "missing rationale");
            s.risks.push({ ...f, target: s.candidate });
            break;
          case "fix": blockers.add(f.key); break;
          default: return pause(s, "inconclusive");
        }
      }
      if (blockers.size) {
        close(s, "failed");
        return followup(s, "B", ...[...blockers].map(key => "fix:" + key));
      }
      const missing = required.filter(k => s.checks[k] !== s.candidate);
      if (missing.length) {
        close(s, "unverified");
        return followup(s, "V", "missing:" + missing.join("+"));
      }
      close(s, "passed");
      s.phase = "prepare";
      break;
    }
    case "prepare":
      if (e.target !== s.candidate || e.web !== true || e.mac !== true || e.reconciled !== true)
        return pause(s, "preview incomplete");
      s.ready = { web: e.target, mac: e.target };
      if (!gate(s)) return pause(s, "missing proof");
      s.phase = "trial";
      break;
    case "trial":
      if (!gate(s) || e.fresh !== true) return pause(s, "expired preview");
      if (e.approve === true) s.phase = "accepted";
      else if (e.defect) followup(s, "B", "fix:" + e.defect);
      else pause(s, "needs decision");
      break;
    default: pause(s, "unknown phase");
  }
}
function event(s, extra = {}) {
  const target = s.candidate;
  return { phase: s.phase, revision: s.revision, target, user: human.has(s.phase),
    ...({
      plan: { tasks: [{ id: "T1", needs: [] }], executable: true }, confirm: { approve: true },
      decide: { authorized: true }, freeze: { independent: true, covered: true },
      develop: { sealed: true, selfPassed: true },
      verify: { independent: true, results: required.map(key => ({ key, target, pass: true })), findings: [] },
      prepare: { web: true, mac: true, reconciled: true }, trial: { approve: true, fresh: true }
    })[s.phase], ...extra };
}
function step(s, extra) { update(s, event(s, extra)); }
function until(s, phase) {
  for (let i = 0; i < 80 && !terminal.has(s.phase) && s.phase !== phase; i++) step(s);
  assert.equal(s.phase, phase, JSON.stringify(s.events));
  return s;
}
function at(phase) { return until(plan(), phase); }
function failed(s, key) {
  step(s, { results: event(s).results.map(r => ({ ...r, pass: r.key !== key })) });
}

test("one-way T1 → B1 → V2 → local trial → explicit acceptance", () => {
  const s = at("verify");
  failed(s, "web");
  until(s, "verify");
  step(s, { results: event(s).results.filter(r => r.key !== "mac") });
  until(s, "verify");
  step(s, { results: [{ key: "mac", target: 2, pass: true }], findings: [
    { kind: "idea", key: "search" }, { key: "pixel", confirmed: true, level: "P3", reason: "decorative" }
  ] });
  until(s, "trial");
  step(s, { open: true });
  assert.equal(s.phase, "trial");
  step(s);
  assert.equal(s.phase, "accepted");
  assert.deepEqual(s.history.map(h => [h.ticket, h.candidate, h.verdict]),
    [["T1", 1, "failed"], ["B1", 2, "unverified"], ["V2", 2, "passed"]]);
  assert.equal(s.session, 1);
  assert.equal(s.risks.length, 1);
  assert.deepEqual(s.backlog, ["search"]);
  assert.equal(s.events.filter(x => x[1] === "develop").length, 2);
});

test("an idea stays out, a rare Must or irreversible harm still blocks", () => {
  const p2 = { key: "screen", confirmed: true, level: "P2", limited: true, reversible: true,
    workaround: true, costExceedsBenefit: true };
  assert.deepEqual(["conservative", "balanced", "fast"].map(p => route(p2, p)), ["fix", "defer", "defer"]);
  assert.equal(route({ ...p2, workaround: false }, "balanced"), "fix");
  for (const forced of [{ must: true }, { harm: true }, { level: "P0" }, { level: "P1" }])
    assert.equal(route({ ...p2, ...forced }, "fast"), "fix");
  assert.equal(route({ kind: "idea", must: true }, "fast"), "unknown");
  const s = at("verify");
  step(s, { findings: [p2] });
  assert.equal(s.reason, "missing rationale");
});

test("self-check stops repeated failures, including A → B → A", () => {
  for (const sequence of [["A", "A"], ["A", "B", "A"]]) {
    const s = at("develop");
    for (const selfFailure of sequence) step(s, { selfFailure, newBasis: true });
    assert.equal(s.reason, "no progress");
  }
  const s = at("develop");
  step(s, { selfFailure: "A", newBasis: true });
  until(s, "accepted");
  assert.equal(s.session, 1);
});

test("a second failure even under a new ticket, or missing proof twice, stops", () => {
  for (const defect of ["web", "mac", "review", "absent"]) {
    const s = at("verify");
    for (let i = 0; i < 2; i++) {
      until(s, "verify");
      if (defect === "absent") step(s, { results: [] });
      else failed(s, defect);
    }
    assert.equal(s.reason, "recurrence");
  }
});

test("a second blocker cannot hide the recurrence of the first", () => {
  const s = at("verify");
  failed(s, "web");
  until(s, "verify");
  step(s, { results: event(s).results.map(r => ({ ...r, pass: r.key === "review" })) });
  assert.equal(s.reason, "recurrence");
});

test("a supplemental run cannot silently reverse a previous result on the same version", () => {
  const s = at("verify");
  step(s, { results: [{ key: "web", pass: true, target: 1 }] });
  until(s, "verify");
  failed(s, "web");
  assert.equal(s.reason, "conflicting evidence");
});

test("revocation during the human wait supersedes an outstanding approval link", () => {
  const s = at("trial"), late = event(s);
  update(s, { phase: "trial", revision: s.revision, revoked: true });
  update(s, late);
  assert.equal(s.phase, "cancelled");
});

test("invalid proof, mislabeled severe harm and corrupt reservations fail closed", () => {
  for (const [phase, invalid] of [
    ["confirm", { approve: "false" }], ["freeze", { covered: 1 }], ["develop", { selfPassed: "false" }],
    ["verify", { independent: "false" }], ["prepare", { reconciled: "false" }], ["trial", { fresh: "false" }]
  ]) {
    const s = at(phase);
    step(s, invalid);
    assert.equal(s.phase, "paused", phase);
  }
  const s = at("verify");
  step(s, { findings: [{ key: "loss", kind: "idea", level: "P0", confirmed: true }] });
  assert.equal(s.ticket, "B1");
  for (const invalid of [NaN, Infinity, -1, null, "40"]) {
    const broken = plan(invalid);
    step(broken);
    assert.equal(broken.phase, "paused");
  }
});

test("only actual model change, parallel work or overflow switches developer session", () => {
  for (const change of ["none", "model", "parallel", "overflow"]) {
    const s = at("freeze");
    if (change === "model") s.model = "B";
    until(s, "verify");
    assert.equal(s.activeModel, "A");
    failed(s, "web");
    until(s, "freeze");
    step(s, { parallel: change === "parallel", overflow: change === "overflow" });
    assert.equal(s.session, change === "none" ? 1 : 2);
    assert.equal(s.activeModel, s.model);
  }
});

test("an obsolete or duplicated completion cannot advance the ledger", () => {
  const s = at("verify"), old = event(s);
  failed(s, "review");
  until(s, "verify");
  const snapshot = structuredClone(s);
  update(s, old);
  update(s, null);
  assert.deepEqual(s, snapshot);
  step(s, { results: old.results });
  assert.equal(s.phase, "paused");
});

test("rejection invalidates trial and both old platform results", () => {
  const s = at("trial"), old = event(s);
  step(s, { approve: false, defect: "web" });
  until(s, "verify");
  assert.deepEqual(s.checks, {});
  assert.deepEqual(s.ready, {});
  until(s, "trial");
  update(s, old);
  step(s, { target: 1 });
  step(s, { user: false });
  assert.equal(s.phase, "trial");
  step(s, { fresh: false });
  assert.equal(s.phase, "paused");
});

test("cycles, missing authority, conflicting evidence and failed preparations never pass", () => {
  const row = { key: "web", pass: true, target: 1 };
  for (const [phase, bad] of Object.entries({
    plan: [{ tasks: [{ id: "a", needs: ["b"] }, { id: "b", needs: ["a"] }] },
      { tasks: [{ id: "a", needs: ["missing"] }] }, { executable: false }], confirm: [{ approve: false }],
    decide: [{ authorized: false }, { exceedsScope: true }], freeze: [{ independent: false }, { covered: false }],
    develop: [{ sealed: false }, { selfPassed: false }],
    verify: [{ independent: false }, { results: null }, { results: [null] }, { findings: [null] },
      { results: [row, { ...row, pass: false }] }, { unstable: true }, { results: [{ ...row, pass: "yes" }] }],
    prepare: [{ web: false }, { mac: false }, { reconciled: false }, { target: 0 }]
  })) for (const extra of bad) {
    const s = at(phase);
    step(s, extra);
    assert.equal(s.phase, "paused", JSON.stringify(extra));
  }
});

test("only a known safe transient can retry, cancellation and revocation dominate", () => {
  for (const phase of ["plan", "decide", "freeze", "develop", "verify", "prepare"]) {
    for (const flag of ["revoked", "cancel"]) {
      const s = at(phase), late = event(s);
      step(s, { [flag]: true });
      update(s, late);
      assert.equal(s.phase, "cancelled");
    }
    const s = at(phase);
    step(s, { timeout: true, safe: false });
    assert.equal(s.phase, "paused");
    const t = at(phase);
    step(t, { timeout: true, safe: true });
    assert.equal(t.phase, phase);
    step(t, { timeout: true, safe: true });
    assert.equal(t.phase, "paused");
  }
});

test("fresh names, recovery and new versions cannot replenish the plan budget", () => {
  let s = plan(24);
  for (let i = 0; i < 50 && !terminal.has(s.phase); i++) {
    step(s, s.phase === "verify" ? { findings: [{ level: "P1", key: "new-" + i, confirmed: true }] } : {});
    s = JSON.parse(JSON.stringify(s));
  }
  assert.equal(s.reason, "budget");
  assert.equal(s.left, 0);
});

// Enumerate all sequences of four verification outcomes. Stop at the first terminal state.
test("625 verification sequences stay bounded and never accept missing checks", () => {
  const outcomes = ["pass", "web", "review", "absent", "novel"];
  const counts = { accepted: 0, paused: 0 };
  for (let code = 0; code < outcomes.length ** 4; code++) {
    let s = plan(18), n = code, last = "";
    for (let ticks = 0; ticks < 30 && !terminal.has(s.phase); ticks++) {
      const input = event(s);
      if (s.phase === "verify") {
        last = outcomes[n % outcomes.length];
        n = Math.floor(n / outcomes.length);
        if (last === "absent") input.results = [];
        if (last === "novel") input.findings.push({ key: "f" + ticks, level: "P0", confirmed: true });
        if (["web", "review"].includes(last)) input.results.find(r => r.key === last).pass = false;
      }
      update(s, input);
      s = JSON.parse(JSON.stringify(s));
      const before = structuredClone(s);
      update(s, input);
      assert.deepEqual(s, before);
      if (s.phase === "accepted" || s.phase === "trial") {
        assert.equal(last, "pass");
        assert.ok(gate(s));
      }
    }
    assert.ok(["accepted", "paused"].includes(s.phase));
    counts[s.phase]++;
  }
  console.log("verification sequences", counts);
  assert.equal(counts.accepted + counts.paused, 625);
});

test("244f6fcb: replay three TAP results and the isolated desktop restart probe", () => {
  const read = name => {
    if (process.env.AGENTDESK_REPLAY) return readFileSync(process.env.AGENTDESK_REPLAY + "/" + name + ".log", "utf8");
    const report = readFileSync(new URL("./workflow-verification.md", import.meta.url), "utf8");
    const block = report.split("\n[" + name + ".log]\n")[1];
    assert.ok(block, "missing evidence for " + name);
    return block.split("\n\n")[0];
  };
  const tap = ["before", "extra", "accepted"].map(read);
  const passed = tap.map((log, i) => {
    assert.match(log, new RegExp("# tests " + [97, 98, 98][i] + "\\b"));
    assert.match(log, /# skipped 0\b/);
    assert.match(log, /# cancelled 0\b/);
    return /# fail 0\b/.test(log);
  });
  assert.deepEqual(passed, [true, false, true]);
  assert.match(tap[1], /^not ok \d+ - 失效目标切换/m);
  // The old self-check is insufficient. Replay the extra regression as independent evidence.
  // The suite alone provides no native GUI or independent reviewer result.
  const s = at("develop");
  step(s, { selfPassed: passed[0] });
  step(s, { results: [{ key: "web", target: 1, pass: passed[1] }] });
  assert.equal(s.ticket, "B1");
  until(s, "verify");
  step(s, { results: [{ key: "web", target: 2, pass: passed[2] }] });
  assert.equal(s.ticket, "V2");
  assert.equal(s.session, 1);
  until(s, "verify");
  const paired = read("pair");
  assert.match(paired, /fresh-web Second collapsed[\s\S]*web changed to First[\s\S]*fresh-web First collapsed/);
  assert.match(paired, /native-probe choose selected \d+[\s\S]*native-probe resume restored \d+/);
  step(s, { results: [{ key: "mac", target: 2, pass: true }] });
  assert.deepEqual(s.checks, { web: 2, mac: 2 });
  assert.equal(s.ticket, "V3");
  until(s, "verify");
  step(s, { results: [] });
  assert.equal(s.reason, "recurrence");
  console.log("historical evidence only", s.history, s.checks, s.phase);
});

test("a worker exits after producing an artifact, before acknowledging it", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "desk-operation-"));
  const path = join(dir, "ledger.db");
  let db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE job(epoch INTEGER, phase TEXT, budget INTEGER); INSERT INTO job VALUES(1,'ready',2)");
    const claim = "UPDATE job SET phase='pending', budget=budget-1 WHERE phase='ready' AND budget>0";
    assert.equal(db.prepare(claim).run().changes, 1);
    db.close();
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { writeFileSync } from "node:fs";
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      writeFileSync(process.argv[1] + ".artifact", "candidate-2", { flag: "wx" });
      db.exec("BEGIN; UPDATE job SET phase='done' WHERE epoch=1");
      process.exit(37);
    `, path], { timeout: 5000 });
    db = new DatabaseSync(path);
    assert.equal(child.status, 37);
    assert.equal(db.prepare(claim).run().changes, 0);
    assert.equal(db.prepare("UPDATE job SET epoch=2 WHERE phase='pending' AND epoch=1").run().changes, 1);
    const finish = db.prepare("UPDATE job SET phase='done' WHERE phase='pending' AND epoch=?");
    assert.equal(finish.run(1).changes, 0);
    assert.equal(readFileSync(path + ".artifact", "utf8"), "candidate-2");
    assert.equal(finish.run(2).changes, 1);
    assert.equal(finish.run(2).changes, 0);
    assert.deepEqual({ ...db.prepare("SELECT * FROM job").get() }, { epoch: 2, phase: "done", budget: 1 });
  } finally {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
