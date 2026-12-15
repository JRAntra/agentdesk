import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { initialize, readBridge } from "./bridge.mjs";
import { defaultAgents } from "./roles.mjs";

try {
  const [cmd = "validate", dir = ".", name] = process.argv.slice(2);
  if (!["init", "validate"].includes(cmd))
    throw Error("Usage: npm run bridge -- init|validate <path> [name]");
  const path = realpathSync(resolve(dir));
  if (cmd === "init") initialize(path, name, defaultAgents);
  const data = readBridge(path);
  if (!data) throw Error("No .agentdesk/ project. Run init.");
  const { bridge, tickets } = data;
  console.log(
    JSON.stringify({
      schemaVersion: bridge.schemaVersion,
      id: bridge.id,
      name: bridge.name,
      documents: bridge.documents.length,
      tickets: tickets.length,
      roles: bridge.roles.length,
    })
  );
} catch (error) {
  console.error(error.code ? "Cannot access the project folder" : error.message);
  process.exitCode = 1;
}
