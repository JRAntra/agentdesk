// Local stdio handshake and version probes only. Never dispatch a task.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { configuration } from "./mcp.mjs";
import { agentDeskHome } from "./events.mjs";

const { projectPath, prefix } = configuration();
const client = new Client({ name: "agentdesk-doctor", version: "2.0.0" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(new URL("./mcp.mjs", import.meta.url)),
        "--project",
        projectPath,
        "--prefix",
        prefix,
      ],
      env: { ...getDefaultEnvironment(), AGENT_DESK_HOME: agentDeskHome() },
    })
  );
  console.log((await client.listTools()).tools.map((t) => t.name));
  const health = await client.callTool({
    name: prefix + "_health",
    arguments: {},
  });
  console.log(health.content[0].text);
  if (health.isError) process.exitCode = 1;
} finally {
  await client.close();
}
