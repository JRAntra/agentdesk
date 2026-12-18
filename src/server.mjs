import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { applyClient as apply, background } from "./store.mjs";

const actions = new Set(("snapshot addProject connectBridge readDocument updateProject saveAgent saveGovernance cancelFeature saveAutomation submitRequirement " +
  "retryRequirement workflowDecision saveWorkflow openPreview addTask updateTask accountStatus sendChat clearChat addAccount listAccounts setupCheck setupAdvise setupRun inspectFolder listRepos " +
  "cloneProject setCodeAccess removeTask removeTasks").split(" "));
const page = ["../dist/index.html", "text/html"], files = new Map([["/", page], ["/index.html", page], ["/app.js", ["../dist/app.js", "text/javascript"]],
  ["/app.css", ["../dist/app.css", "text/css"]], ["/web-bridge.js", ["../ui/web-bridge.js", "text/javascript"]]]);
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'none'", limit = 256 * 1024;
const headers = { "Cache-Control": "no-store", "Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin", "Cross-Origin-Opener-Policy": "same-origin" };
const local = (host) => Number(/^(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})$/.exec(host)?.[1]) <= 65535;

export function createDeskServer(token, handle = apply) {
  if (typeof token !== "string" || !/^[!-~]{32,512}$/.test(token)) throw new Error("AGENT_DESK_TOKEN 须为 32–512 位无空格的可打印 ASCII 字符");
  const expected = Buffer.from("Bearer " + token);
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    const fail = (status) => res.writeHead(status, { "Content-Type": "application/json" }).end('{"error":"请求失败"}');
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    try {
      const { host, origin, authorization } = req.headers, file = files.get(req.url);
      // Origin must match Host: a forwarded local port may differ from the listening one.
      if (!local(host) || (origin !== undefined && origin !== "http://" + host)) return fail(403);
      if (req.url !== "/api") {
        if (!file || req.method !== "GET") return fail(404);
        let body = await readFile(new URL(file[0], import.meta.url), "utf8");
        if (file === page)
          body = body.replace("connect-src 'none'", "connect-src 'self'").replace('<script src="app.js">', '<script src="web-bridge.js"></script><script src="app.js">');
        res.setHeader("Content-Type", file[1] + "; charset=utf-8");
        return res.end(body);
      }
      const site = req.headers["sec-fetch-site"], actual = Buffer.from(authorization || "");
      if (req.method !== "POST") return fail(405);
      if (!origin || (site && site !== "same-origin")) return fail(403);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return fail(401);
      if (req.headers["content-type"] !== "application/json") return fail(415);
      if (Number(req.headers["content-length"]) > limit) return fail(413);
      let chunks = [], size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > limit) return fail(413);
        chunks.push(chunk);
      }
      const { action, payload = {} } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!actions.has(action) || !payload || typeof payload !== "object" || Array.isArray(payload)) return fail(400);
      const result = await handle(action, payload);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ result }));
    } catch {
      fail(400);
    }
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4317), supplied = process.env.AGENT_DESK_TOKEN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT 无效");
  delete process.env.AGENT_DESK_TOKEN;
  if (supplied === undefined && !process.stdout.isTTY) throw new Error("非交互启动请设置 AGENT_DESK_TOKEN");
  const token = supplied ?? randomBytes(32).toString("base64url");
  createDeskServer(token).listen(port, "127.0.0.1", () => {
    const url = "http://127.0.0.1:" + port + "/";
    console.log(supplied ? url + " 请在地址末尾附加 #token= 和编码后的令牌" : url + "#token=" + token);
    background();
  });
}
