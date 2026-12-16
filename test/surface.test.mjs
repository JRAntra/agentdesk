import { project } from "./setup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { apply } from "../src/store.mjs";
import { createDeskServer } from "../src/server.mjs";
import { respond } from "../src/chat.mjs";
import { routingKey } from "../src/catalog.mjs";

const dir = project("surface");
let id;
test("store actions keep the snapshot contract", async () => {
  let s = await apply("addProject", { path: dir, name: "Surface" });
  id = s.project.id;
  assert.equal(s.project.name, "Surface");
  assert.ok(s.project.bridge.documents.length && !("content" in s.project.bridge.documents[0]), "documents are listed without content");
  const doc = await apply("readDocument", { projectId: id, path: s.project.bridge.documents[0].path });
  assert.ok(doc.content.length > 0);
  s = await apply("addTask", { projectId: id, title: "记录", agentId: "fullstack", description: "说明" });
  const t = s.tasks[0];
  s = await apply("updateTask", { projectId: id, taskId: t.id, expectedAt: t.updatedAt, agentId: "fullstack", status: "done", message: "完成" });
  assert.equal(s.tasks[0].status, "done");
  await assert.rejects(apply("updateTask", { projectId: id, taskId: t.id, expectedAt: t.updatedAt, agentId: "fullstack", status: "todo", message: "旧" }));
  s = await apply("saveGovernance", { projectId: id, config: { ...s.project.governance.localConfig, economy: 0 } });
  assert.equal(s.project.governance.localConfig.economy, 0);
  const tl = s.project.agents.find((a) => a.id === "tl");
  s = await apply("saveAgent", { projectId: id, agent: { ...tl, name: "TL" }, syncDispatch: true, expectedRoute: routingKey(tl) });
  assert.equal(s.project.agents.find((a) => a.id === "tl").name, "TL");
});

test("chat answers from tickets and code, proposes requirements", async () => {
  await apply("setCodeAccess", { projectId: id, on: true });
  for (const text of ["keep 在哪？", "帮我加一个导出功能"]) {
    let pending;
    await apply("sendChat", { projectId: id, text }, { chat: (p, m) => { pending = respond(p, m); } });
    await pending;
  }
  const { chat } = await apply("snapshot", { projectId: id });
  const replies = chat.filter((m) => m.role !== "user");
  assert.equal(replies.length, 2);
  assert.match(replies[0].text, /已查阅：src\/app\.js/, "a defined identifier is read up front");
  assert.equal(replies[1].proposal.title, "导出日报");
  await apply("clearChat", { projectId: id });
  assert.equal((await apply("snapshot", { projectId: id })).chat.length, 0);
});

test("web server: token, host and same-origin checks", async () => {
  const token = "t".repeat(40), server = createDeskServer(token, async (a) => ({ a }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://localhost:" + server.address().port;
  const call = (headers) => fetch(base + "/api", { method: "POST", headers: { "Content-Type": "application/json", Origin: base, ...headers }, body: '{"action":"snapshot"}' });
  assert.equal((await call({})).status, 401);
  assert.equal((await call({ Authorization: "Bearer " + token, Origin: "http://evil.test" })).status, 403);
  assert.deepEqual(await (await call({ Authorization: "Bearer " + token })).json(), { result: { a: "snapshot" } });
  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /web-bridge\.js/);
  server.close();
});

test("MCP server lists tools and reads project documents", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/mcp.mjs", import.meta.url)), "--project", dir], { env: process.env, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (id, method, params = {}) => { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); return JSON.parse((await lines.next()).value).result; };
  assert.equal((await ask(1, "initialize", { protocolVersion: "2025-06-18" })).protocolVersion, "2025-06-18");
  const names = (await ask(2, "tools/list")).tools.map((t) => t.name);
  assert.deepEqual(names, ["agentdesk_health", "agentdesk_project_context", "agentdesk_read_document", "agentdesk_inbox", "agentdesk_report", "agentdesk_delegate"]);
  const ctx = JSON.parse((await ask(3, "tools/call", { name: "agentdesk_project_context", arguments: {} })).content[0].text);
  const read = JSON.parse((await ask(4, "tools/call", { name: "agentdesk_read_document", arguments: { path: ctx.bridge.documents[0].path } })).content[0].text);
  assert.ok(read.content.length > 0);
  const report = await ask(5, "tools/call", { name: "agentdesk_report", arguments: { title: "接单", agentId: "fullstack", status: "running", message: "开始" } });
  assert.ok(!report.isError);
  child.kill();
});
