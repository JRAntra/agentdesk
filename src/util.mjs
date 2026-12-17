import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

// Require a word boundary so the end of identifiers such as "task-" cannot start a key.
export const sensitive =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:\bsk-(?:ant-|proj-)?|AIza|gh[pousr]_|github_pat_|ya29\.)[\w.-]{16,}|\bBearer\s+[\w.~+/-]{16,}=*|(?:api[_-]?key|password|client_secret|access_token|refresh_token|cookie)\s*["']?\s*[:=]\s*["']?[^\s"',}]{5,}|(?<![\w.+-])(?!git@)[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;
export const ID = /^[a-zA-Z0-9_.:-]{1,120}$/;
export const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export const STATUSES = "todo running blocked review done failed".split(" ");
export const EFFORTS = "low medium high xhigh max ultra persistent".split(" ");
export const isEffort = (v) => EFFORTS.includes(v);
export function optionalEffort(v) {
  if (v !== undefined && v !== "" && !isEffort(v)) throw new TypeError("未知的 effort 取值");
  return v || undefined;
}
export const iso = () => new Date().toISOString();
export const later = (prev, now = Date.now()) => new Date(Math.max(now, prev ? Date.parse(prev) + 1 : 0)).toISOString();
export const home = () => process.env.AGENT_DESK_HOME || join(homedir(), "Library/Application Support/AgentDesk");
export const digest = (v) => createHash("sha256").update(v).digest("hex");
export const projectId = (path) => digest(realpathSync(path)).slice(0, 20);
export function check(ok, message = "请核对自动化设置") {
  if (!ok) throw Object.assign(new Error(message), { publicReason: message });
}

const bad = (v, n) => typeof v !== "string" || v.length > n || sensitive.test(v) || /[\p{Cc}\p{Cf}]/u.test(v.replace(/[\n\r\t]/g, ""));
export function clean(value, limit, message = "请检查输入长度，并移除敏感信息或控制字符") {
  if (bad(value, limit)) throw new Error(message);
  return value.trim();
}
export const valid = (s, max) => !bad(s, max) && !!s.trim();
export function eventTitle(value, limit = 120) {
  const v = typeof value === "string" ? value.trim().replace(/\s+/gu, " ") : "";
  if (!v || bad(v, limit)) throw new Error("Provide a short, sanitized title and message.");
  return v;
}
export function estimateTokens(text) {
  const s = String(text ?? ""), other = s.replace(/[\0-\x7f]/g, "").length;
  return Math.ceil((s.length - other) / 3.5 + other);
}
export function parseJSON(text) {
  const t = String(text ?? "").trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"), a = t.indexOf("{"), b = t.lastIndexOf("}");
  try { return JSON.parse(t); } catch {}
  try { return a >= 0 && b > a ? JSON.parse(t.slice(a, b + 1)) : undefined; } catch {}
}
export const safePath = (p) => typeof p === "string" && p.length <= 240 && !sensitive.test(p) && p.split("/").every((n) =>
  /^[a-zA-Z0-9_@-][a-zA-Z0-9_@.-]*$/.test(n) && !n.endsWith(".") &&
  !/^(node_modules|vendor|credentials|secrets?|id_rsa|package(-lock)?\.json|npm-shrinkwrap\.json|Dockerfile|Jenkinsfile)$|\.(pem|p12|key|env|pfx|crt|kdbx|db|sqlite|lock)$/i.test(n));
export const within = (p, paths) => safePath(p) && paths.some((d) => p === d || p.startsWith(d + "/"));

export const toolPath = [process.env.PATH, "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"].filter(Boolean).join(delimiter);
const toolEnv = () => ({
  HOME: process.env.HOME || homedir(), PATH: toolPath, LANG: "en_US.UTF-8", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
  GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", GIT_ALLOW_PROTOCOL: "https:ssh",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new", ...(process.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }),
});
export const cmd = (bin, args, { cwd, timeout = 20000, input, env = toolEnv() } = {}) => new Promise((resolve) => {
  const child = execFile(bin, args, { cwd, env, timeout, maxBuffer: 4_000_000 }, (e, out, err) =>
    resolve({ ok: !e, missing: e?.code === "ENOENT", code: e?.code, out: String(out ?? ""), err: String(err ?? "") }));
  if (input !== undefined) child.stdin?.end(input);
});
export const git = (cwd, ...args) => cmd("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd });
export function detach(script, args, onError) {
  const { AGENT_DESK_TOKEN, ...env } = process.env;
  const child = spawn(process.execPath, [script, ...args], { env: { ...env, PATH: toolPath }, detached: true, stdio: "ignore" });
  child.on("error", onError).unref();
  return child;
}
export const clip = (s, n) => (typeof s === "string" && s.length > n ? s.slice(0, n) + "…" : s ?? "");
export function listing(files, limit = 5000) {
  const lines = [...Map.groupBy(files, (f) => f.path.replace(/\d+/g, "#")).values()].flatMap((g) => g.length > 3
    ? [g[0].path + " 等 " + g.length + " 个同构文件"] : g.map((f) => f.path + (f.bytes ? " " + Math.ceil(f.bytes / 1000) + "k" : "")));
  const s = lines.join("\n"), cut = s.slice(0, s.lastIndexOf("\n", limit));
  return s.length <= limit ? s : cut + "\n⋯ 其余 " + (lines.length - cut.split("\n").length) + " 项省略";
}
