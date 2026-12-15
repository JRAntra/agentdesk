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
