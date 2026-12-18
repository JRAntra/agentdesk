// Opt-in macOS integration test. Uses an isolated home and the locked dependencies.
import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

assert.equal(process.platform, "darwin");
const dir = await realpath(await mkdtemp(join(tmpdir(), "agentdesk-mac-")));
process.env.AGENT_DESK_HOME = join(dir, "data");
const { preparePreview, probePreview, cleanupPreview } = await import("../src/preview.mjs");
const cwd = join(dir, "repo"), feature = randomUUID(), id = randomBytes(32).toString("hex");
const settings = { target: "mac", macScheme: "AgentDesk" };
try {
  await mkdir(cwd);
  for (const path of ["build.mjs", "ui", "src", "mac", "package.json", "package-lock.json"])
    await cp(new URL("../" + path, import.meta.url), join(cwd, path), { recursive: true });
  const candidate = await preparePreview({ feature, cwd, id, settings, guard() {}, signal: AbortSignal.timeout(360000) });
  const flow = { id: feature, v7: { settings, candidate, verified: id } };
  assert.equal((await probePreview(flow)).mac.hash, candidate.mac.hash);
  assert.match(candidate.mac.hash, /^[a-f0-9]+$/);
  await cleanupPreview(feature, candidate);
  await assert.rejects(probePreview(flow));
  console.log("AgentDesk macOS build, isolated install, signature, sample UI and cleanup passed");
} finally {
  await rm(dir, { recursive: true, force: true });
}
