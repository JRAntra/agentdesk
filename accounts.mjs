import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agentDeskHome } from "./events.mjs";
import { platforms } from "./catalog.mjs";

const execute = promisify(execFile);
function platform(id) {
  const item = platforms.find((p) => p.id === id);
  if (!item) throw Error("无效的平台");
  return item;
}
function registry(fn) {
  const home = resolve(agentDeskHome());
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = join(home, "profiles.sqlite");
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    throw Error("无效的账号目录");
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS profiles(id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL, UNIQUE(provider,label))",
    );
    return fn(db);
  } finally {
    db.close();
  }
}
function builtins(provider) {
  return [
    { provider, id: "default", label: "默认账号" },
    ...(provider === "claude"
      ? [{ provider, id: "secondary", label: "第二账号" }]
      : []),
  ];
}
export function listAccounts() {
  const extra = registry((db) =>
    db.prepare("SELECT provider,id,label FROM profiles ORDER BY rowid").all(),
  );
  return platforms.flatMap(({ id }) => [
    ...builtins(id),
    ...extra
      .filter((p) => p.provider === id && /^p-[a-f0-9]{12}$/.test(p.id))
      .map((p) => ({ ...p })),
  ]);
}
export function assertAccount(id, provider) {
  platform(provider);
  const row =
    builtins(provider).find((item) => item.id === id) ||
    (typeof id === "string" &&
      /^p-[a-f0-9]{12}$/.test(id) &&
      listAccounts().find((item) => item.provider === provider && item.id === id));
  if (!row) throw Error("无效的账号，请重新选择");
  return row;
}
export function addAccount({ provider, label = "" }) {
  platform(provider);
  const rows = listAccounts().filter((p) => p.provider === provider);
  if (
    typeof label !== "string" ||
    /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(label) ||
    label.trim().length > 32
  )
    throw Error("请输入最多 32 个字符的账号名称");
  label = label.trim();
  if (!label) {
    let n = rows.length + 1;
    do {
      label = "账号 " + n++;
    } while (rows.some((p) => p.label === label));
  }
  if (rows.some((p) => p.label === label)) throw Error("此账号名称已使用");
  const id = "p-" + randomBytes(6).toString("hex");
  registry((db) =>
    db.prepare("INSERT INTO profiles VALUES(?,?,?)").run(id, provider, label),
  );
  return { id, provider, label };
}
export async function cliEnvironment(account = "default", provider = "claude") {
  assertAccount(account, provider);
  const home = homedir();
  const env = {
    HOME: home,
    PATH: [
      join(home, ".local/share/agentdesk-bridge"),
      join(home, ".local/bin"),
      dirname(process.execPath),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      ...(process.env.PATH || "").split(delimiter).filter((p) => p.startsWith("/")),
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS",
    ].join(delimiter),
    LANG: "en_US.UTF-8",
    TMPDIR: tmpdir(),
    ...(process.env.USER ? { USER: process.env.USER } : {}),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  if (account !== "default") {
    const dir = resolve(
      agentDeskHome(),
      account === "secondary" ? "claude-secondary" : provider + "-" + account,
    );
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw Error("无效的账号目录");
    if (provider === "claude") env.CLAUDE_CONFIG_DIR = dir;
    else if (provider === "codex") env.CODEX_HOME = dir;
    else {
      env.HOME = dir;
      for (const [k, part] of Object.entries({
        CONFIG: ".config",
        CACHE: ".cache",
        DATA: ".local/share",
        STATE: ".local/state",
      }))
        env["XDG_" + k + "_HOME"] = join(dir, part);
      if (provider === "copilot") env.COPILOT_HOME = join(dir, ".copilot");
    }
  }
  return env;
}

const probes = {
  claude: ["auth", "status", "--json"],
  codex: ["login", "status"],
  gemini: ["login", "--status"],
  copilot: ["auth", "status"],
  cursor: ["status"],
  opencode: ["auth", "list"],
};
function masked(value) {
  const m =
    typeof value === "string" && value.match(/([\w.+-]+)@([a-z0-9.-]+\.[a-z]{2,})/i);
  return m ? m[1][0] + "•••" + m[1].slice(-1) + "@" + m[2] : undefined;
}
async function probe(row, cache) {
  const { id, provider } = row;
  const [bin] = platform(provider).command.split(" ");
  try {
    const env = await cliEnvironment(id, provider);
    if (provider === "copilot") {
      const help = await execute(bin, ["--help"], {
        cwd: env.TMPDIR,
        env,
        timeout: 8000,
        maxBuffer: 131072,
      });
      if (!/\bauth\s+status\b/i.test(help.stdout))
        return { ...row, loggedIn: null, error: "请在 Copilot 内确认" };
    }
    const key = bin + ":" + id;
    if (!cache.has(key))
      cache.set(
        key,
        execute(bin, probes[provider] ?? probes.opencode, {
          cwd: env.TMPDIR,
          env,
          timeout: 10000,
          maxBuffer: 65536,
        }).catch((error) => {
          if (error.code === 1 && !error.killed) return error;
          throw error;
        }),
      );
    const r = await cache.get(key);
    const out = (r.stdout + "\n" + r.stderr).replace(/\x1b\[[0-9;]*m/g, "");
    let loggedIn, identity;
    if (provider === "claude") {
      const data = JSON.parse(r.stdout);
      loggedIn = data.loggedIn;
      identity = masked(data.email);
    } else if (bin === "opencode") {
      const display = {
        deepseek: /\bdeepseek\b/i,
        xai: /\bx[ .-]?ai\b|\bgrok\b/i,
        mistral: /\bmistral\b/i,
        moonshotai: /\bmoonshot(?:ai)?\b|\bkimi\b/i,
      };
      if (display[provider] && display[provider].test(out) && !r.code)
        return { ...row, loggedIn: true };

      const count = out.match(/\b(\d+)\s+(?:credentials?|accounts?)\b/i);
      if (count) {
        loggedIn = provider === "opencode" && Number(count[1]) > 0;
        identity = count[1] + " 项凭据";
      }
    } else if (
      /not (?:signed|logged) in|not authenticated|please (?:log|sign) in|no active (?:account|session)/i.test(
        out,
      )
    )
      loggedIn = false;
    else if (
      !r.code &&
      (["codex", "gemini"].includes(provider) ||
        /logged in|signed in|authenticated as/i.test(out))
    ) {
      loggedIn = true;
      identity =
        masked(out) ||
        (/using ChatGPT/i.test(out)
          ? "ChatGPT"
          : /using (?:an )?api key/i.test(out)
            ? "API Key"
            : undefined);
    }
    if (typeof loggedIn !== "boolean") throw Error();
    return { ...row, loggedIn, ...(loggedIn && identity ? { identity } : {}) };
  } catch (error) {
    return {
      ...row,
      loggedIn: null,
      error: error.code === "ENOENT" ? "未安装 " + bin : "无法查询登录状态",
    };
  }
}
export async function accountStatus() {
  const rows = listAccounts(),
    results = [],
    cache = new Map();
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < rows.length) {
        const i = next++;
        results[i] = await probe(rows[i], cache);
      }
    }),
  );
  return results;
}

// Terminal receives only a short file URL. Long PATH values must never pass
// through the interactive shell's line editor or end up in shell history.
export async function prepareLogin(id, provider = "claude") {
  assertAccount(id, provider);
  const env = await cliEnvironment(id, provider);
  const dir = await mkdtemp(join(tmpdir(), "AgentDesk-"));
  const file = join(dir, provider + ".command");
  const args = [
    "TERM=xterm-256color",
    "HOME=" + homedir(),
    "PATH=" + env.PATH,
    "LANG=" + env.LANG,
    "AGENT_DESK_HOME=" + resolve(agentDeskHome()),
    "TMPDIR=" + env.TMPDIR,
    ...(env.USER ? ["USER=" + env.USER] : []),
    process.execPath,
    "--disable-warning=ExperimentalWarning",
    fileURLToPath(new URL("./login.mjs", import.meta.url)),
    provider,
    id,
  ];
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const script = [
    "#!/bin/sh",
    "cd / || exit 1",
    "/bin/rm -f " + quote(file),
    "/bin/rmdir " + quote(dir),
    "exec /usr/bin/env -i " + args.map(quote).join(" "),
    "",
  ].join("\n");
  try {
    await writeFile(file, script, { mode: 0o700, flag: "wx" });
    return file;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function loginAccount(id, provider = "claude") {
  assertAccount(id, provider);
  if (process.platform !== "darwin") throw Error("请在 macOS 上启动登录");
  const file = await prepareLogin(id, provider);
  try {
    await execute("/usr/bin/open", ["-a", "Terminal", file], { timeout: 30000 });
    return { started: true };
  } catch {
    await rm(dirname(file), { recursive: true, force: true });
    throw Error("无法打开终端，请检查 Terminal 是否可用");
  }
}
