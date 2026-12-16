import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { apply, sweepJobCopies } from "./store.mjs";
import { recover } from "./queue.mjs";
import { kick } from "./worker.mjs";

const actions = new Set([
  "snapshot",
  "addProject",
  "connectBridge",
  "shareHistory",
  "readDocument",
  "updateProject",
  "saveAgent",
  "saveGovernance","cancelFeature",
  "saveAutomation",
  "submitRequirement",
  "retryRequirement",
  "addTask",
  "updateTask",
  "accountStatus",
  "sendChat",
  "clearChat",
  "addAccount",
  "listAccounts",
  "setupCheck",
  "setupAdvise",
  "setupRun",
  "inspectFolder",
  "listRepos",
  "cloneProject",
  "setCodeAccess",
]);
const files = new Map([
  ["/", ["dist/index.html", "text/html"]],
  ["/index.html", ["dist/index.html", "text/html"]],
  ["/app.js", ["dist/app.js", "text/javascript"]],
  ["/app.css", ["dist/app.css", "text/css"]],
  ["/web-bridge.js", ["web-bridge.js", "text/javascript"]],
]);
const limit = 256 * 1024;
const csp =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function local(host) {
  const match = /^(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})$/.exec(host);
  return match && Number(match[1]) <= 65535;
}

export function createDeskServer(token, handle = apply) {
  if (typeof token !== "string" || !/^[!-~]{32,512}$/.test(token))
    throw new Error("AGENT_DESK_TOKEN 须为 32 至 512 位可打印 ASCII 字符，不含空格");
  const expected = Buffer.from("Bearer " + token);
  return createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      function fail(status) {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end('{"error":"请求失败"}');
      }
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Security-Policy", csp);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "same-origin");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      try {
        const { host, origin, authorization } = req.headers;
        // A forwarded local port may differ from the server's listening port.
        if (!local(host) || (origin !== undefined && origin !== "http://" + host))
          return fail(403);
        if (req.url !== "/api") {
          const file = files.get(req.url);
          if (!file || req.method !== "GET") return fail(404);
          const [name, type] = file;
          let body = await readFile(new URL(name, import.meta.url), "utf8");
          if (type === "text/html") {
            body = body
              .replace("connect-src 'none'", "connect-src 'self'")
              .replace(
                '<script src="app.js">',
                '<script src="web-bridge.js"></script><script src="app.js">'
              );
          }
          res.setHeader("Content-Type", type + "; charset=utf-8");
          return res.end(body);
        }
        if (req.method !== "POST") return fail(405);
        if (
          !origin ||
          (req.headers["sec-fetch-site"] &&
            req.headers["sec-fetch-site"] !== "same-origin")
        )
          return fail(403);
        const actual = Buffer.from(authorization || "");
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
          return fail(401);
        if (req.headers["content-type"] !== "application/json") return fail(415);
        if (Number(req.headers["content-length"]) > limit) return fail(413);
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > limit) return fail(413);
          chunks.push(chunk);
        }
        const { action, payload = {} } = JSON.parse(
          Buffer.concat(chunks).toString("utf8")
        );
        if (
          !actions.has(action) ||
          !payload ||
          typeof payload !== "object" ||
          Array.isArray(payload)
        )
          return fail(400);
        const result = await handle(action, payload, { kick });
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ result }));
      } catch {
        fail(400);
      }
    }
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT 无效");
  const supplied = process.env.AGENT_DESK_TOKEN;
  delete process.env.AGENT_DESK_TOKEN;
  if (supplied === undefined && !process.stdout.isTTY)
    throw new Error("非交互启动请设置 AGENT_DESK_TOKEN");
  const token = supplied ?? randomBytes(32).toString("base64url");
  const server = createDeskServer(token);
  sweepJobCopies().catch(() => {});
  server.listen(port, "127.0.0.1", () => {
    const url = `http://127.0.0.1:${port}/`;
    console.log(
      supplied
        ? url + " 请在地址末尾附加 #token= 和编码后的令牌"
        : url + "#token=" + token
    );
    function resume() {
      try {
        for (const { projectId, id } of recover()) kick(projectId, id);
      } catch {
        console.error("暂时无法检查派工队列，稍后重试");
      }
    }
    resume();
    setInterval(resume, 30000).unref();
  });
}
