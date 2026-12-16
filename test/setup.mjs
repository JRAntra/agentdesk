// Isolated HOME, data folder and fake model CLIs. Import first: modules read the environment on load.
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
export const root = realpathSync(mkdtempSync(join(tmpdir(), "agentdesk-test-")));
const home = join(root, "home"), bin = join(home, ".local", "bin");
mkdirSync(bin, { recursive: true });
for (const c of ["claude", "codex", "agy", "docker"]) { copyFileSync(new URL("fake-cli.cjs", import.meta.url), join(bin, c)); chmodSync(join(bin, c), 0o755); }
Object.assign(process.env, { HOME: home, AGENT_DESK_HOME: join(root, "desk"), PATH: bin + ":" + process.env.PATH });
export const log = join(home, "calls.jsonl");
// A small git project: one source file with two constants and a test script.
export function project(name = "proj") {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/app.js"), "// Chat limits.\nconst keep = 300;\nconst shown = 80;\nexport function summarize(tasks) {\n  return tasks.slice(0, keep).map((t) => t.title);\n}\n" +
    Array.from({ length: 120 }, (_, i) => "export const filler" + i + " = " + i + ";").join("\n") + "\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, scripts: { test: "node -e 0" } }));
  const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...a], { cwd: dir });
  g("init", "-q", "-b", "main"); g("add", "."); g("commit", "-qm", "init");
  return dir;
}
