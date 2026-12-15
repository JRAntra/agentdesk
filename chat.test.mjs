import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-chat-")));
const root = join(home, "project");
mkdirSync(root);
process.env.AGENT_DESK_HOME = join(home, "desk");
process.env.AGENT_DESK_SAMPLE_ROOT = root;
const { apply, connect } = await import("./store.mjs");
const { respond, parseReply, finishChat, staleMs } = await import("./chat.mjs");
test.after(() => rmSync(home, { recursive: true, force: true }));

const kicked = [];
const options = { kick: () => {}, chat: (projectId, id) => kicked.push(id) };
const { project } = await apply("snapshot");
const projectId = project.id;

test("parses an optional requirement proposal from the last marker line", () => {
  assert.deepEqual(parseReply("进度正常。"), { text: "进度正常。", proposal: undefined });
  const reply = parseReply(
    '可以实现，建议按成员筛选。\nAGENTDESK_REQUIREMENT {"title":"日报按成员筛选","description":"切换成员后只显示该成员的工作"}'
  );
  assert.equal(reply.text, "可以实现，建议按成员筛选。");
  assert.deepEqual(reply.proposal, {
    title: "日报按成员筛选",
    description: "切换成员后只显示该成员的工作",
  });
  const broken = parseReply("好的。\nAGENTDESK_REQUIREMENT {broken");
  assert.equal(broken.text, "好的。");
  assert.equal(broken.proposal, undefined);
  const secret = parseReply(
    'ok\nAGENTDESK_REQUIREMENT {"title":"x","description":"api_key=abcdefgh"}'
  );
  assert.equal(secret.proposal, undefined);
});

test("a message queues one Tech Leader reply with project context", async () => {
  const sent = await apply("sendChat", { projectId, text: "现在进度怎么样？" }, options);
  assert.deepEqual(
    sent.chat.map((m) => [m.role, m.state, m.text]),
    [
      ["user", "done", "现在进度怎么样？"],
      ["tl", "pending", ""],
    ]
  );
  const pending = sent.chat[1].id;
  assert.deepEqual(kicked, [pending]);
  await assert.rejects(
    apply("sendChat", { projectId, text: "再问一次" }, options),
    /正在回复/
  );
  let seen;
  await respond(projectId, pending, async (p, payload) => {
    seen = payload;
    return {
      answer:
        '目前没有进行中的需求。\nAGENTDESK_REQUIREMENT {"title":"增加导出","description":"导出日报"}',
    };
  });
  assert.equal(seen.question, "现在进度怎么样？");
  assert.deepEqual(seen.history, []);
  assert.ok(Array.isArray(seen.tasks));
  const { chat } = await apply("snapshot", { projectId });
  assert.equal(chat[1].state, "done");
  assert.equal(chat[1].text, "目前没有进行中的需求。");
  assert.deepEqual(chat[1].proposal, { title: "增加导出", description: "导出日报" });
  // A finished reply is never overwritten by a late worker.
  assert.equal(finishChat(projectId, pending, { error: "late" }), false);
});

test("later turns carry history, and failures are reported in the thread", async () => {
  const sent = await apply("sendChat", { projectId, text: "继续" }, options);
  const pending = sent.chat.at(-1).id;
  let seen;
  await respond(projectId, pending, async (p, payload) => {
    seen = payload;
    return { error: "quota" };
  });
  assert.deepEqual(
    seen.history.map((m) => m.role),
    ["user", "tl"]
  );
  const { chat } = await apply("snapshot", { projectId });
  assert.equal(chat.at(-1).state, "failed");
  assert.match(chat.at(-1).text, /额度/);
});

test("rejects sensitive text and recovers from a stale reply", async () => {
  await assert.rejects(
    apply("sendChat", { projectId, text: "token: api_key=abcdefghij" }, options),
    /敏感/
  );
  const sent = await apply("sendChat", { projectId, text: "在吗" }, options);
  const pending = sent.chat.at(-1).id;
  connect()
    .prepare("UPDATE chats SET at=? WHERE id=?")
    .run(new Date(Date.now() - staleMs - 1000).toISOString(), pending);
  const { chat } = await apply("snapshot", { projectId });
  assert.equal(chat.find((m) => m.id === pending).state, "failed");
  await apply("sendChat", { projectId, text: "重新问" }, options);
});

test("requirements submitted from chat appear as thread cards", async () => {
  const id = randomUUID();
  const result = await apply(
    "submitRequirement",
    { projectId, id, chat: true, title: "日报按成员筛选", description: "" },
    options
  );
  const card = result.chat.at(-1);
  assert.equal(card.kind, "requirement");
  assert.equal(card.ref, id);
  assert.equal(card.text, "日报按成员筛选");
  assert.ok(result.tasks.some((t) => t.id === id && t.isRequirement));
  const cleared = await apply("clearChat", { projectId }, options);
  assert.deepEqual(cleared.chat, []);
  assert.ok(cleared.tasks.some((t) => t.id === id));
});

test("a worker that cannot start fails the reply instead of blocking the thread", async () => {
  const result = await apply(
    "sendChat",
    { projectId, text: "启动失败" },
    {
      chat: () => {
        throw new Error("spawn failed");
      },
    }
  );
  assert.equal(result.chat.at(-1).state, "failed");
  await apply("sendChat", { projectId, text: "可以继续发送" }, options);
});

test("the PM sees the codebase and reads code only when allowed", async () => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const git = (...a) => execFileSync("git", a, { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, "cart.js"), "export function total(items) { return items.length; }\n");
  writeFileSync(join(root, "keys.js"), "const api_key = 'sk-abcdefghijklmnopqrstuvwx';\n");
  writeFileSync(join(root, "api.js"), "// Sends the session.\nconst auth = 'Bearer abcdefghijklmnopqrstuvwxyz012345';\nexport const url = '/api';\n");
  writeFileSync(join(root, "draft.js"), "untracked\n");
  git("add", "cart.js", "keys.js", "api.js");
  git("-c", "user.name=D", "-c", "user.email=d@x", "commit", "-qm", "Add cart total");
  await apply("clearChat", { projectId });
  assert.equal((await apply("snapshot", { projectId })).codeAccess, false);

  const ask = async (text) => {
    const sent = await apply("sendChat", { projectId, text }, options);
    return sent.chat.at(-1).id;
  };
  // Off: one call, listing and commits only, a lookup request is ignored.
  let calls = [];
  await respond(projectId, await ask("购物车总价怎么算？"), async (p, payload, s, task) => {
    calls.push({ payload, task });
    return { answer: 'AGENTDESK_LOOKUP {"files":["cart.js"]}\n需要开启查阅代码后才能确认。' };
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload.codebase.files.sort(), ["api.js", "cart.js", "keys.js"]);
  assert.equal(calls[0].payload.codebase.contents, false);
  assert.match(calls[0].payload.codebase.commits[0], /Add cart total/);
  assert.match(calls[0].task, /没有开启「允许查阅代码」/);
  let { chat } = await apply("snapshot", { projectId });
  assert.equal(chat.at(-1).text, "需要开启查阅代码后才能确认。");

  // On: the PM asks for files, gets tracked, non-secret contents, then answers.
  await apply("setCodeAccess", { projectId, on: true });
  assert.equal((await apply("snapshot", { projectId })).codeAccess, true);
  calls = [];
  await respond(projectId, await ask("购物车总价怎么算？"), async (p, payload, s, task) => {
    calls.push({ payload, task });
    if (calls.length === 1)
      return {
        answer:
          'AGENTDESK_LOOKUP {"files":["cart.js","keys.js","api.js","draft.js","../etc/passwd"],"search":["total","api_key=x"]}',
      };
    return { answer: "total() 目前返回商品数量，不是金额。" };
  });
  assert.equal(calls.length, 2);
  const found = calls[1].payload.lookup;
  assert.deepEqual(found.files.map((f) => f.path), ["cart.js", "api.js"]);
  assert.match(found.files[0].content, /items\.length/);
  assert.equal(
    found.files[1].content,
    "// Sends the session.\n[已隐去疑似敏感信息的一行]\nexport const url = '/api';\n"
  );
  assert.deepEqual(found.skipped, ["keys.js"]);
  assert.deepEqual(found.matches.map((m) => m.term), ["total"]);
  assert.match(found.matches[0].lines[0], /^cart\.js:1:/);
  assert.match(calls[1].task, /lookup 中是你上一步要求查阅的文件内容/);
  ({ chat } = await apply("snapshot", { projectId }));
  assert.equal(chat.at(-1).text, "total() 目前返回商品数量，不是金额。\n\n（已查阅：cart.js、api.js）");
  await apply("setCodeAccess", { projectId, on: false });
});

test("long files keep their head and the passages around search terms", async () => {
  const { excerpt } = await import("./chat.mjs");
  const text = Array.from({ length: 2000 }, (_, i) => (i === 1500 ? "function guard() {" : "line " + i)).join("\n");
  const part = excerpt(text, ["guard"], 3000);
  assert.equal(part.truncated, true);
  assert.ok(part.content.length <= 3000);
  assert.match(part.content, /^line 0\n/);
  assert.match(part.content, /…（第 1489 行）\nline 1488\n/);
  assert.match(part.content, /function guard\(\) \{\nline 1501/);
  assert.deepEqual(excerpt("short", ["x"], 100), { content: "short" });
});

test("the PM reads manifests but never secrets or lockfiles", async () => {
  const { readable } = await import("./chat.mjs");
  for (const ok of ["package.json", "Dockerfile", ".github/workflows/ci.yml", "src/app.js", ".agentdesk/project.json"])
    assert.equal(readable(ok), true, ok);
  for (const bad of [".env", ".env.local", "config/.npmrc", "certs/server.key", "a/id_rsa.pub", "package-lock.json", "yarn.lock", "node_modules/x/index.js", "data/app.sqlite", "../x", "secrets/a.txt"])
    assert.equal(readable(bad), false, bad);
});
