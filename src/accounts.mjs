// Local CLI accounts, each extra one in its own config directory. Credentials never pass through AgentDesk.
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { cmd, home } from "./util.mjs";
import { platforms } from "./catalog.mjs";

const script = fileURLToPath(import.meta.url), ID = /^p-[a-f0-9]{12}$/;
function platform(id) {
  const item = platforms.find((p) => p.id === id);
  if (!item) throw Error("无效的平台");
  return item;
}
function registry(fn) {
  const dir = resolve(home()), file = join(dir, "profiles.sqlite");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("无效的账号目录");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS profiles(id TEXT PRIMARY KEY, provider TEXT NOT NULL, " +
      "label TEXT NOT NULL, UNIQUE(provider,label))");
    return fn(db);
  } finally {
    db.close();
  }
}
const builtins = (provider) =>
  [{ provider, id: "default", label: "默认账号" }, ...(provider === "claude" ? [{ provider, id: "secondary", label: "第二账号" }] : [])];
export function listAccounts() {
  const extra = registry((db) => db.prepare("SELECT provider,id,label FROM profiles ORDER BY rowid").all());
  return platforms.flatMap(({ id }) => [...builtins(id), ...extra.filter((p) => p.provider === id && ID.test(p.id)).map((p) => ({ ...p }))]);
}
export function assertAccount(id, provider) {
  platform(provider);
  const row = builtins(provider).find((a) => a.id === id) || (ID.test(id) && listAccounts().find((a) => a.provider === provider && a.id === id));
  if (!row) throw Error("无效的账号，请重新选择");
  return row;
}
export function addAccount({ provider, label = "" }) {
  platform(provider);
  if (typeof label !== "string" || /[\x00-\x1f\x7f‪-‮⁦-⁩]/.test(label) || label.trim().length > 32) throw Error("请输入最多 32 个字符的账号名称");
  const rows = listAccounts().filter((p) => p.provider === provider), taken = (l) => rows.some((p) => p.label === l);
  label = label.trim();
  for (let n = rows.length + 1; !label; n++) if (!taken("账号 " + n)) label = "账号 " + n;
  if (taken(label)) throw Error("此账号名称已使用");
  const id = "p-" + randomBytes(6).toString("hex");
  registry((db) => db.prepare("INSERT INTO profiles VALUES(?,?,?)").run(id, provider, label));
  return { id, provider, label };
}
export async function cliEnvironment(account = "default", provider = "claude") {
  assertAccount(account, provider);
  const h = homedir(), env = {
    HOME: h, LANG: "en_US.UTF-8", TMPDIR: tmpdir(), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    PATH: [join(h, ".local/share/agentdesk-bridge"), join(h, ".local/bin"), dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin",
      ...(process.env.PATH || "").split(delimiter).filter((p) => p.startsWith("/")),
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS"].join(delimiter),
    ...(process.env.USER && { USER: process.env.USER }),
  };
  if (account === "default") return env;
  const dir = resolve(home(), account === "secondary" ? "claude-secondary" : provider + "-" + account);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error("无效的账号目录");
  if (provider === "claude") env.CLAUDE_CONFIG_DIR = dir;
  else if (provider === "codex") env.CODEX_HOME = dir;
  else {
    env.HOME = dir;
    for (const [k, part] of Object.entries({ CONFIG: ".config", CACHE: ".cache", DATA: ".local/share", STATE: ".local/state" }))
      env["XDG_" + k + "_HOME"] = join(dir, part);
  }
  return env;
}

const probes = { claude: ["auth", "status", "--json"], codex: ["login", "status"], gemini: ["login", "--status"] };
function masked(v) {
  const m = typeof v === "string" && v.match(/([\w.+-]+)@([a-z0-9.-]+\.[a-z]{2,})/i);
  return m ? m[1][0] + "•••" + m[1].slice(-1) + "@" + m[2] : undefined;
}
async function probe(row, cache) {
  const { id, provider } = row, [bin] = platform(provider).command.split(" ");
  let r = {};
  try {
    const env = await cliEnvironment(id, provider), key = bin + ":" + id;
    if (!cache.has(key)) cache.set(key, cmd(bin, probes[provider], { cwd: env.TMPDIR, env, timeout: 10000 }));
    r = await cache.get(key);
    if (!r.ok && r.code !== 1) throw Error();
    const out = (r.out + "\n" + r.err).replace(/\x1b\[[0-9;]*m/g, ""), data = provider === "claude" && JSON.parse(r.out);
    const loggedIn = data ? data.loggedIn
      : /not (?:signed|logged) in|not authenticated|please (?:log|sign) in|no active (?:account|session)/i.test(out) ? false : r.ok || undefined;
    if (typeof loggedIn !== "boolean") throw Error();
    const identity = loggedIn && (data ? masked(data.email)
      : masked(out) || (/using ChatGPT/i.test(out) ? "ChatGPT" : /using (?:an )?api key/i.test(out) ? "API Key" : undefined));
    return { ...row, loggedIn, ...(identity && { identity }) };
  } catch {
    return { ...row, loggedIn: null, error: r.missing ? "未安装 " + bin : "无法查询登录状态" };
  }
}
export async function accountStatus() {
  const cache = new Map();
  return Promise.all(listAccounts().map((r) => probe(r, cache)));
}

// Terminal gets only a short file path: a long PATH never goes through the shell's line editor.
export async function prepareLogin(id, provider = "claude") {
  const env = await cliEnvironment(id, provider), dir = await mkdtemp(join(tmpdir(), "AgentDesk-")), file = join(dir, provider + ".command");
  const q = (v) => "'" + v.replaceAll("'", "'\\''") + "'";
  const args = ["TERM=xterm-256color", "HOME=" + homedir(), "PATH=" + env.PATH, "LANG=" + env.LANG, "AGENT_DESK_HOME=" + resolve(home()),
    "TMPDIR=" + env.TMPDIR, ...(env.USER ? ["USER=" + env.USER] : []), process.execPath, "--disable-warning=ExperimentalWarning",
    script, provider, id];
  try {
    await writeFile(file, ["#!/bin/sh", "cd / || exit 1", "/bin/rm -f " + q(file), "/bin/rmdir " + q(dir),
      "exec /usr/bin/env -i " + args.map(q).join(" "), ""].join("\n"), { mode: 0o700, flag: "wx" });
    return file;
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}
export async function loginAccount(id, provider = "claude") {
  assertAccount(id, provider);
  if (process.platform !== "darwin") throw Error("请在 macOS 上启动登录");
  const file = await prepareLogin(id, provider);
  if ((await cmd("/usr/bin/open", ["-a", "Terminal", file], { timeout: 30000 })).ok) return { started: true };
  await rm(dirname(file), { recursive: true, force: true });
  throw Error("无法打开终端，请检查 Terminal 是否可用");
}

// `node src/accounts.mjs <provider> <account>`: interactive login in that account's directory.
async function login(provider = "claude", id = "secondary") {
  const { label } = assertAccount(id, provider), { command, name } = platform(provider), [bin, ...args] = command.split(" ");
  const env = await cliEnvironment(id, provider);
  if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
  console.log("AgentDesk · " + name + " · " + label + "\n\n$ " + command);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  if ((await rl.question("按回车开始登录，Ctrl+C 取消。请在平台的授权页面完成验证。").finally(() => rl.close())).trim()) return 1;
  const child = spawnSync(bin, args, { env: { ...env, TERM: "xterm-256color" }, cwd: env.TMPDIR, stdio: "inherit" });
  console.log(child.error ? "无法启动 " + bin + "，请确认已安装该 CLI。" : child.status === 0 ? "登录流程已结束，请返回 AgentDesk 刷新状态。" : "登录未完成，请检查上方提示。");
  return child.status ?? 1;
}
if (process.argv[1] && resolve(process.argv[1]) === script)
  login(...process.argv.slice(2)).then((c) => (process.exitCode = c), () => {
    console.error("未启动登录，请核对平台和账号。");
    process.exitCode = 1;
  });
