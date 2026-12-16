import { optionalEffort } from "./effort.mjs";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const statuses = ["todo", "running", "blocked", "review", "done", "failed"];
const providers = ["OpenAI", "Anthropic", "Google"];
const identifier = /^[a-zA-Z0-9_.:-]{1,120}$/;
import { sensitive } from "./privacy.mjs";
export { sensitive };
import { publish } from "./bridge.mjs";
function summary(value, limit) {
  if (typeof value !== "string" || sensitive.test(value))
    throw new Error("Provide a short, sanitized title and message.");
  const normalized = value.trim().replace(/\s+/gu, " ");
  if (!normalized || normalized.length > limit || /[\p{Cc}\p{Cf}]/u.test(normalized))
    throw new Error("Provide a short, sanitized title and message.");
  return normalized;
}

export const eventTitle = (value) => summary(value, 120);

export function agentDeskHome() {
  return (
    process.env.AGENT_DESK_HOME ||
    join(homedir(), "Library", "Application Support", "AgentDesk")
  );
}

export function projectId(projectPath) {
  return createHash("sha256")
    .update(realpathSync(projectPath))
    .digest("hex")
    .slice(0, 20);
}

export async function reportEvent(
  input,
  { projectPath = process.cwd(), source = "report" } = {}
) {
  const {
    id = randomUUID(),
    agentId,
    status,
    provider,
    model,
    effort,
    requestedEffort,
    tokens,
    durationMs,
    kind,
  } = input;
  if (
    ![id, agentId, model, kind].every(
      (value, index) =>
        (index >= 2 && value === undefined) ||
        (typeof value === "string" && identifier.test(value) && !sensitive.test(value))
    ) ||
    !statuses.includes(status) ||
    (provider !== undefined && !providers.includes(provider)) ||
    ![tokens, durationMs].every(
      (value) => value === undefined || (Number.isSafeInteger(value) && value >= 0)
    ) ||
    !["bridge", "report"].includes(source)
  ) {
    throw new Error("Invalid event metadata.");
  }
  const event = {
    id,
    title: eventTitle(input.title),
    agentId,
    status,
    at: new Date().toISOString(),
    message: summary(input.message, 360),
    model,
    effort: optionalEffort(effort),
    requestedEffort: optionalEffort(requestedEffort),
    provider,
    tokens,
    durationMs,
    kind,
    source,
  };
  // Reports (MCP, external CLI or standalone delegate) must not shadow
  // locally owned jobs even if the project has no bridge or lost its tickets.
  const database = join(agentDeskHome(), "desk.sqlite");
  if (lstatSync(database, { throwIfNoEntry: false })) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=3000");
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='requirements'").get() &&
          db.prepare("SELECT 1 FROM requirements WHERE project=? AND id=?").get(projectId(projectPath), id))
        throw Error("自动任务只能通过调度器更新");
    } finally {
      db.close();
    }
  }
  publish(realpathSync(projectPath), event, { kind: "report" });
  const file = join(agentDeskHome(), "events", projectId(projectPath) + ".jsonl");
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, JSON.stringify(event) + "\n", { mode: 0o600 });
  return id;
}

async function main(args) {
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--project" || !args[1]))
    throw new Error("Usage: node events.mjs [--project /path] < event.json");
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 4096) throw new Error("Event input exceeds 4096 characters.");
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error("Provide one JSON event on stdin.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Provide one JSON event on stdin.");
  const id = await reportEvent(input, { projectPath: args[1] });
  process.stdout.write(JSON.stringify({ id }) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      (error.code ? "Could not write the AgentDesk event." : error.message) + "\n"
    );
    process.exitCode = 1;
  }
}
