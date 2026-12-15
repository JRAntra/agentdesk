import { cliEnvironment } from "./accounts.mjs";
import { spawnSync } from "node:child_process";
const env = await cliEnvironment("secondary");
const child = spawnSync("claude", ["auth", "login"], {
  env,
  cwd: env.TMPDIR,
  stdio: "inherit",
});
if (child.error) console.error("Cannot start Claude Code. Check PATH.");
process.exitCode = child.status ?? 1;
