import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { createDeskServer } from "./server.mjs";

const token = randomBytes(32).toString("hex");

test("requires a token even on loopback", () => {
  for (const value of ["", "a".repeat(31), " ".repeat(50), undefined])
    assert.throws(() => createDeskServer(value), /AGENT_DESK_TOKEN/);
});

test("only authorized same-origin JSON actions reach the store", async t => {
  const calls = [];
  const server = createDeskServer(token, async (action, payload) => {
    calls.push({ action, payload });
    if (action === "addProject") throw new Error("private path");
    return { ok: true };
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const host = "localhost:9999";
  const headers = {
    host,
    origin: "http://" + host,
    authorization: "Bearer " + token,
    "content-type": "application/json",
  };
  function send(
    path = "/api",
    extra = {},
    body = '{"action":"snapshot"}',
    method = "POST"
  ) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          method,
          path,
          headers: { ...headers, ...extra },
        },
        res => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", chunk => (text += chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode, text, headers: res.headers })
          );
        }
      );
      req.on("error", reject);
      req.end(body);
    });
  }
  for (const [expected, path, extra, body, method] of [
    [401, "/api", { authorization: "" }],
    [401, "/api", { authorization: "Bearer " + "0".repeat(64) }],
    [403, "/api", { host: "example.org", origin: "http://example.org" }],
    [403, "/api", { origin: "http://localhost:9998" }],
    [403, "/api", { origin: "" }],
    [403, "/api", { "sec-fetch-site": "cross-site" }],
    [405, "/api", {}, "", "OPTIONS"],
    [415, "/api", { "content-type": "text/plain" }],
    [413, "/api", {}, "x".repeat(262145)],
    [413, "/api", { "transfer-encoding": "chunked" }, "x".repeat(262145)],
    [400, "/api", {}, "{"],
    [400, "/api", {}, '{"action":"loginAccount"}'],
    [400, "/api", {}, '{"action":"snapshot","payload":[]}'],
    [404, "/../store.mjs", {}, "", "GET"],
    [404, "/app.js?query", {}, "", "GET"],
  ]) {
    const response = await send(path, extra, body, method);
    assert.equal(response.status, expected);
    assert.equal(response.headers["access-control-allow-origin"], undefined);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(JSON.parse((await send()).text), { result: { ok: true } });
  assert.deepEqual(calls, [{ action: "snapshot", payload: {} }]);
  const failed = await send("/api", {}, '{"action":"addProject"}');
  assert.equal(failed.status, 400);
  assert.doesNotMatch(failed.text, /private path/);
  const bridge = await send("/web-bridge.js", { authorization: "" }, "", "GET");
  assert.equal(bridge.status, 200);
  assert.match(
    bridge.headers["content-security-policy"],
    /frame-ancestors 'none'/
  );
  assert.match(bridge.headers["content-security-policy"], /connect-src 'self'/);
  assert.ok(!bridge.text.includes(token));
  const page = await send("/", { authorization: "" }, "", "GET");
  assert.equal(page.status, 200);
  assert.match(page.text, /web-bridge\.js.*app\.js/);
  assert.doesNotMatch(page.text, /connect-src 'none'/);
});

test("web bridge removes fragment and keeps folder and clipboard calls local", async () => {
  const window = { prompt: () => "/project" };
  let copied, replaced, sent;
  runInNewContext(
    await readFile(new URL("web-bridge.js", import.meta.url), "utf8"),
    {
      window,
      URLSearchParams,
      location: { hash: "#token=" + token, pathname: "/" },
      history: {
        replaceState(a, b, path) {
          replaced = path;
        },
      },
      navigator: {
        clipboard: {
          writeText(value) {
            copied = value;
          },
        },
      },
      fetch: async (path, options) => {
        sent = { path, options };
        return { ok: true, json: async () => ({ result: 42 }) };
      },
    }
  );
  assert.equal(window.agentDeskWeb, true);
  assert.equal(replaced, "/");
  assert.equal(await window.desk("chooseFolder"), "/project");
  window.prompt = () => "relative";
  await assert.rejects(window.desk("chooseFolder"), /绝对路径/);
  await window.desk("copyText", { text: "sample" });
  assert.equal(copied, "sample");
  await assert.rejects(
    window.desk("loginAccount", { account: "secondary" }),
    /login:secondary/
  );
  assert.equal(sent, undefined);
  assert.equal(await window.desk("snapshot"), 42);
  assert.equal(sent.path, "/api");
  assert.equal(sent.options.headers.Authorization, "Bearer " + token);
});
