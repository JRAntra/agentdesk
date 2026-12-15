import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { assertAccount, cliEnvironment } from "./accounts.mjs";
import { platforms } from "./catalog.mjs";

async function login() {
  const [provider = "claude", id = "secondary"] = process.argv.slice(2);
  const profile = assertAccount(id, provider);
  const { command, name } = platforms.find((p) => p.id === provider);
  const [bin, ...args] = command.split(" ");
  const env = await cliEnvironment(id, provider);
  if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
  console.log("AgentDesk · " + name + " · " + profile.label + "\n");
  console.log("$ " + command);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      "按回车开始登录，Ctrl+C 取消。请在平台的授权页面完成验证。",
    );
    if (answer.trim()) return 1;
  } finally {
    rl.close();
  }
  const child = spawnSync(bin, args, {
    env: { ...env, TERM: "xterm-256color" },
    cwd: env.TMPDIR,
    stdio: "inherit",
  });
  if (child.error) console.error("无法启动 " + bin + "，请确认已安装该 CLI。");
  else
    console.log(
      child.status === 0
        ? "登录流程已结束，请返回 AgentDesk 刷新状态。"
        : "登录未完成，请检查上方提示。",
    );
  return child.status ?? 1;
}
try {
  process.exitCode = await login();
} catch {
  console.error("未启动登录，请核对平台和账号。");
  process.exitCode = 1;
}
