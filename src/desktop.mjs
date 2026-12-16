// The Mac app's backend: one JSON request per stdin line, one JSON reply per stdout line.
import { createInterface } from "node:readline";
import { apply, background } from "./store.mjs";

background();
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let id = null;
  try {
    const request = JSON.parse(line);
    id = request.id ?? null;
    const reply = apply(request.action, request.payload).then((result) => ({ id, result }), (error) => ({ id, error: error.message }));
    // 辅助配置 and cloning may take minutes: they answer when done without holding the queue.
    if (/^(setup[A-Z]|cloneProject$|listRepos$|inspectFolder$)/.test(request.action)) reply.then((r) => console.log(JSON.stringify(r)));
    else console.log(JSON.stringify(await reply));
  } catch (error) {
    console.log(JSON.stringify({ id, error: error instanceof SyntaxError ? "无效请求" : error.message }));
  }
}
