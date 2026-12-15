import { execFile } from "node:child_process";
import { lstat, mkdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { agentDeskHome } from "./events.mjs";

const execute = promisify(execFile);
const labels = { default: "默认账号", secondary: "第二账号" };

// Use the same allowlist for status, interactive login and model calls.
// Never inherit a caller's Claude credentials or change process.env.
export async function cliEnvironment(account = "default") {
  if (account !== "default" && account !== "secondary")
    throw new Error("无效的 Claude 账号");
  const home = homedir();
  const env = {
    HOME: home,
    PATH: [
      join(home, ".local/share/agentdesk-bridge"),
      join(home, ".local/bin"),
      dirname(process.execPath),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      ...(process.env.PATH || "")
        .split(delimiter)
        .filter(p => p.startsWith("/")),
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS",
    ].join(delimiter),
    LANG: "en_US.UTF-8",
    TMPDIR: tmpdir(),
    ...(process.env.USER ? { USER: process.env.USER } : {}),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  if (account === "secondary") {
    const dir = resolve(agentDeskHome(), "claude-secondary");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw new Error("无效的账号目录");
    env.CLAUDE_CONFIG_DIR = dir;
  }
  return env;
}

export async function accountStatus() {
  return Promise.all(
    Object.entries(labels).map(async ([id, label]) => {
      const status = { id, label, loggedIn: false };
      try {
        const env = await cliEnvironment(id);
        // Logged-out Claude can still provide a valid JSON result with exit code 1.
        const { stdout } = await execute(
          "claude",
          ["auth", "status", "--json"],
          {
            cwd: env.TMPDIR,
            env,
            timeout: 10000,
            maxBuffer: 65536,
          }
        ).catch(error => {
          if (error.code === 1 && !error.killed) return error;
          throw error;
        });
        const { loggedIn } = JSON.parse(stdout);
        if (typeof loggedIn !== "boolean") throw new Error();
        return { ...status, loggedIn };
      } catch (error) {
        return {
          ...status,
          error:
            error.code === "ENOENT" ? "未找到 Claude CLI" : "无法查询登录状态",
        };
      }
    })
  );
}

// No interpolation into AppleScript. Terminal receives only the fixed command
// and individually shell-quoted values from the CLI environment allowlist.
const loginScript = `on run argv
  set cmd to "cd / && /usr/bin/env -i TERM=xterm-256color"
  repeat with arg in argv
    set cmd to cmd & " " & quoted form of (contents of arg)
  end repeat
  tell application "Terminal"
    activate
    do script (cmd & " claude auth login")
  end tell
end run`;

export async function loginAccount(id) {
  if (typeof id !== "string" || !Object.hasOwn(labels, id))
    throw new Error("无效的 Claude 账号");
  if (process.platform !== "darwin") throw new Error("请在 macOS 上启动登录");
  try {
    const env = await cliEnvironment(id);
    await execute(
      "/usr/bin/osascript",
      [
        "-e",
        loginScript,
        ...Object.entries(env).map(([key, value]) => key + "=" + value),
      ],
      { timeout: 30000 }
    );
    return { started: true };
  } catch {
    throw new Error("无法启动 Claude 登录，请检查终端自动化权限和账号目录");
  }
}
