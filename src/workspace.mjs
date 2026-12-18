// Shared, policy-constrained repository and delivery primitives. No agent scheduling.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { check, clip, home, sensitive, toolPath, within } from "./util.mjs";
import { depsHash, lockfiles, testImage as defaultImage } from "./setup.mjs";
import { parseRuns } from "./validity.mjs";

const exec = promisify(execFile);
const env = () => ({ HOME: process.env.HOME, PATH: toolPath, LANG: "en_US.UTF-8", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "https:file:ssh", ...(process.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }) });
const git = (cwd, signal, ...args) => exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=!gh auth git-credential", ...args],
  { cwd, signal, env: env(), timeout: 120000, maxBuffer: 1_000_000 }).then((r) => r.stdout, () => check(false, "Git 操作失败，请检查仓库、网络和 GitHub 登录"));
const isOrigin = (url, repo) => ["https://github.com/" + repo, "git@github.com:" + repo].includes(url.replace(/\.git$/, ""));
export { git, env, isOrigin, kind };
// The end of a test log; lines that look like secrets are hidden.
export function testLog(stdout = "", stderr = "", limit = 8000, lineLimit = 500) {
  const text = (String(stdout) + "\n" + String(stderr)).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, "")
    .split("\n").map((l) => (sensitive.test(l) ? "[已隐去疑似敏感信息的一行]" : l.slice(0, lineLimit))).join("\n").trim();
  return text.length > limit ? "…（只保留最后 " + limit + " 字符）\n" + text.slice(-limit) : text;
}
// Repeats collapse; a long log keeps lines around failures, then its tail.
export function failureLog(log) {
  const runs = [];
  for (const line of log.split("\n")) runs.at(-1)?.line === line ? runs.at(-1).n++ : runs.push({ line, n: 1 });
  const lines = runs.map((r) => r.line + (r.n > 1 ? "（重复 " + r.n + " 行）" : ""));
  // TAP diagnostics belong to individual cases. Reserve room for the call site
  // even when an assertion dumps a whole DOM or prints a long expected value.
  const cases = [], errors = [];
  let current;
  for (const line of lines) {
    if (/^\s*not ok \d+/.test(line)) {
      current = { title: clip(line.trim(), 210), frames: new Set(), detail: [] };
      cases.push(current);
    } else if (/^\s*(?:\.\.\.$|ok \d+|# Subtest:)/.test(line)) current = null;
    else if (!current) {
      // A test file can fail on import, before the TAP runner emits its first case.
      if (errors.length < 4 && /\b\w*Error:|Cannot find (?:module|package)/i.test(line)) errors.push(line);
    } else if (/\/work\/repo\/[\w@./-]+:\d+:\d+/.test(line)) current.frames.add(line.trim());
    else if (!/^\s*(?:---|duration_ms:|failureType:|type:|stack:)|node:internal\//.test(line)) current.detail.push(line);
  }
  if (cases.length) {
    const limit = Math.min(1400, Math.floor(5600 / Math.min(cases.length, 6)));
    const failures = cases.slice(0, 6).map(({ title, frames, detail }) => {
      const stack = clip([...frames].join("\n"), 520);
      return [title, clip(detail.join("\n").trim(), limit - title.length - stack.length), stack].filter(Boolean).join("\n");
    });
    return [clip(errors.join("\n"), 800), ...failures, cases.length > 6 ? "另有 " + (cases.length - 6) + " 项失败" : ""].filter(Boolean).join("\n");
  }
  log = lines.join("\n");
  if (log.length <= 1000) return log;
  const failing = (l) => !/^\s*(?:ok \d+|# (?:Subtest|evidence):)/.test(l) &&
    /not ok|\bfail(?:ed|ure)?\b|error|\bexpected\b|\bactual\b|assert|✗|×|at .+:\d+/i.test(l);
  const picked = lines.filter((_, i) => lines.slice(Math.max(0, i - 3), i + 2).some(failing)).join("\n");
  return picked.length > 200 ? picked.slice(0, 700) + "\n⋯\n" + log.slice(-300) : log.slice(-1000);
}

// Counts and one line per test case from TAP output (node --test and most runners), so reviewers see what ran.
export function testSummary(out, evidenceLimit = 2000) {
  const lines = String(out ?? "").split("\n"), cases = [], diagnostics = [];
  for (const l of lines) {
    const detail = /^\s*# evidence: (.+)$/.exec(l);
    if (detail) diagnostics.push("· " + clip(testLog(detail[1], "", 500), evidenceLimit > 2000 ? 400 : 160));
    const m = /^(\s*)(not ok|ok) \d+ - (.+?)(?:\s+#\s*(SKIP|TODO).*)?$/i.exec(l);
    if (m && !/^test\/.+\.m?[jt]s$/.test(m[3])) cases.push(m[1] + (m[2] === "ok" ? (m[4] ? "○ " : "✓ ") : "✗ ") + m[3].slice(0, 120));
  }
  const counts = ["tests", "pass", "fail", "skipped", "todo"].map((k) => lines.find((l) => new RegExp("^# " + k + " \\d+$").test(l.trim()))?.trim().slice(2))
    .filter(Boolean);
  // Preserve all short diagnostics. Bound the log by length rather than dropping
  // middle assertions just because a suite emits more than twelve short records.
  let details = diagnostics;
  if (diagnostics.join("\n").length > evidenceLimit) {
    const occurrences = new Map();
    for (const line of diagnostics) occurrences.set(line, (occurrences.get(line) ?? 0) + 1);
    details = [...occurrences].map(([line, n]) => n === 1 ? line : line + "（记录 " + n + " 次）");
    // Drop repetitive output before sacrificing distinct records in the middle.
    if (details.join("\n").length > evidenceLimit) {
      const count = Math.min(details.length, evidenceLimit <= 2000 ? 12 : Math.floor(evidenceLimit / 80));
      const width = Math.max(1, Math.floor((evidenceLimit - 32) / count) - 2);
      if (count < details.length) {
        const head = Math.floor(count / 2);
        details = [...details.slice(0, head), "⋯ 省略 " + (details.length - count) + " 条记录", ...details.slice(head - count)];
      }
      details = details.map(line => clip(line, width));
    }
  }
  const titles = cases.length > 80 ? [...cases.slice(0, 40), "⋯ 省略 " + (cases.length - 80) + " 项", ...cases.slice(-40)] : cases;
  return [counts.join(" · "), ...details, ...titles].filter(Boolean).join("\n");
}
// Report only the observed sequence of public script names, never the
// commands themselves. A separately run build does not establish this link.
export function buildTrace(output, script, scripts) {
  const pre = "pre" + script;
  if (scripts?.[pre]?.trim() !== "npm run build" || !scripts.build || !scripts[script]) return "";
  const lines = output.replaceAll("\r\n", "\n").split("\n", 48);
  const steps = lines.flatMap((line, i) => {
    const match = /^> (\S+) ([\w.:-]+)$/.exec(line);
    if (!match || lines[i + 1] !== "> " + scripts[match[2]]) return [];
    return [{ pkg: match[1], name: match[2] }];
  });
  return [pre, "build", script].every((name, i) => steps[i]?.name === name && steps[i].pkg === steps[0].pkg)
    ? "同一容器 npm 执行记录 · " + pre + " → build → " + script : "";
}
// One npm script in a throwaway container: no network, read-only root, tmpfs copy. Throws only if Docker is unusable.
// On Linux the container runs as the owner of the private run copy (root included, still without capabilities).
export async function testInDocker(cwd, test, signal, image = defaultImage, scripts, suite) {
  check(/^[\w][\w.:-]{0,70}$/.test(test) && !cwd.includes(",") && /^[a-z0-9][a-z0-9._:/@-]+$/.test(image));
  const name = "agentdesk-" + randomUUID(), user = process.platform === "linux" ? process.getuid() + ":" + process.getgid() : "1000:1000";
  const precheck = suite?.mode === "precheck";
  // Never execute a generated case on the host. Preflight loads modules but
  // excludes all named tests, since the new feature may not exist yet.
  const prepare = precheck ? '' : suite?.mode === "probe-build" ? 'node build.mjs;' :
    'npm run "$1"; if [ -f /opt/check/verify.mjs ]; then node /opt/check/verify.mjs "$1"; fi;';
  const command = precheck ? 'node --check "$f" && node --test --test-reporter=tap --test-name-pattern="(?!)" "$f"' :
    'node --test --test-reporter=tap "$f"';
  const script = 'set -eu; mkdir /work/repo; cd /work/repo; tar -C /source --exclude=.git -cf /work/src.tar . && tar -xf /work/src.tar || exit 125; if [ -d /opt/deps/node_modules ]; then ln -s /opt/deps/node_modules node_modules; fi; ' +
    prepare + (suite ? ' failed=0; for t in /frozen/*.mjs; do f="./.desk-$(basename "$t")"; test ! -e "$f"; cp "$t" "$f"; echo "DESK-CASE $f"; ' + command + ' || failed=1; done; exit "$failed"' : '');
  if (suite) check(!suite.path.includes(",") && suite.count > 0, "冻结测试路径无效");
  try {
    const out = await exec("docker", ["run", "--name", name, "--pull=never", "--rm", "--network=none", "--read-only", "--user=" + user,
      "--memory=2g", "--cpus=2", "--pids-limit=256", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--tmpfs=/tmp:rw,exec,nosuid,size=256m",
      "--tmpfs=/work:rw,exec,nosuid,size=1g,mode=1777", "--env", "HOME=/tmp", "--mount", "type=bind,src=" + cwd + ",dst=/source,readonly",
      ...(suite ? ["--mount", "type=bind,src=" + suite.path + ",dst=/frozen,readonly"] : []),
      "--entrypoint", "/bin/sh", image, "-c", script, "test", test], { env: env(), timeout: precheck ? 30000 : 180000, signal, maxBuffer: 4_000_000 });
    const measured = suite?.ids && parseRuns(testLog(out.stdout,"",4_000_000),suite.ids);
    if(precheck){
      check(measured?.length===suite.count,"测试预检没有完整加载用例");
      return {ok:true,log:"已完成语法与模块加载预检"};
    }
    let cases;
    if (suite) {
      const runs = out.stdout.split(/^DESK-CASE .+$/m).slice(1);
      check(runs.length === suite.count && runs.every(s => /^# pass [1-9]\d*$/m.test(s) &&
        !/^# (fail|cancelled|skipped|todo) [1-9]/m.test(s)), "冻结测试缺少完整运行证据，禁止放行");
      const ids = [...out.stdout.matchAll(/^DESK-CASE (?:\.\/\.desk-)?([A-Z0-9-]+)\.mjs\s*$/gm)].map(m=>m[1]);
      check(ids.length === runs.length && new Set(ids).size === ids.length && (!suite.ids || suite.ids.every(id=>ids.includes(id))),
        "冻结用例编号与执行记录不匹配");
      cases = ids.map((id,i)=>id+" pass "+runs[i].match(/^# pass (\d+)/m)[1]+" · "+
        testLog(runs[i].split("\n").filter(l=>/^ok \d+/.test(l)).join(" "), "", 180)).join("\n");
    }
    return { ok: true, cases, runs:measured, log: testLog(out.stdout, out.stderr, 1600), summary: testSummary(out.stdout, 8000),
      lifecycle: buildTrace(out.stdout, test, scripts) };
  } catch (e) {
    if (e.publicReason) throw e;
    if (e.killed || signal?.aborted || typeof e.code !== "number") await exec("docker", ["rm", "-f", name], { env: env(), timeout: 10000 }).catch(() => {});
    signal?.throwIfAborted();
    const log = failureLog(testLog(e.stdout, e.stderr, 4_000_000));
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { ok: false, environment:"测试输出超限", log: "测试输出超过 4 MB，已被终止。请减少测试中的打印输出。\n" + log };
    if (e.killed) return { ok: false, environment:"测试运行超时", log: "测试在 "+(precheck?30:180)+" 秒内没有结束，已被终止。请检查死循环、未关闭的定时器或服务器、等待网络（容器无网络）等。\n" + log };
    check(typeof e.code === "number" && e.code > 0 && e.code < 125, "Docker 不可用或镜像缺失");
    // Failed TAP still contains evidence of which regressions actually ran.
    // Keep it separate from the error fingerprint and never credit the gate.
    const observed = testSummary(e.stdout).split("\n").filter(s => /^(?:tests \d+|· )/.test(s));
    const partial = [observed[0], ...observed.slice(1).slice(-4)].filter(Boolean).join("\n");
    const runs=suite?.ids && parseRuns(testLog(e.stdout,"",4_000_000),suite.ids);
    const environment=/ENOSPC|EAI_AGAIN|EADDRINUSE|out of memory|command not found/i.test(log) ? "运行环境异常" : undefined;
    return { ok: false, runs, environment, log: log || "测试失败，没有输出", partial: clip(partial, 850) };
  }
}

export const contextLimit = 300000, patchLimit = 150000;
// A change the model can fix from the message, unlike a policy or system failure.
export class ChangeRejected extends Error {}
async function kind(cwd, file) {
  let cur = cwd;
  for (const part of file.split("/")) {
    const stat = await lstat((cur = join(cur, part))).catch((e) => { if (e.code !== "ENOENT") throw e; });
    if (!stat) return "missing";
    if (stat.isSymbolicLink()) return "link";
    if (cur === join(cwd, file)) return stat.isFile() && stat.nlink === 1 ? "file" : "special";
    if (!stat.isDirectory()) return "special";
  }
}
// Applies {path, old, new} edits and {path, content} files; all are checked before any is written.
export async function writeChanges(cwd, paths, files, proposed, created, partial = new Set()) {
  if (!Array.isArray(proposed) || !proposed.length) throw new ChangeRejected("开发成员没有给出任何代码修改（edits 和 files 都为空）");
  if (proposed.length > 80) throw new ChangeRejected("一次给出了 " + proposed.length + " 条修改，超过 80 条上限，请合并同一文件的相邻修改或收敛范围");
  const next = new Map(), whole = new Set(), problems = [];
  const judge = async (file, item) => {
    if (!within(file, paths)) return "不在授权范围内，只能修改或新建授权路径中的文件：" + paths.join("、");
    const isEdit = typeof item.old === "string" || typeof item.new === "string", text = isEdit ? item.new : item.content;
    if (typeof text !== "string" || text.includes("\0") || sensitive.test(text)) return "内容为空、是二进制或疑似包含密钥等敏感信息";
    const state = await kind(cwd, file);
    if (state === "link" || state === "special") return "是链接或非常规文件，不能写入";
    let current = next.get(file);
    if (current === undefined && state === "file") {
      if (!files.includes(file)) return "已存在但没有提供给你阅读，不能覆盖或修改；请只修改材料中的文件";
      current = await readFile(join(cwd, file), "utf8");
    }
    if (!isEdit) {
      const repeated = whole.has(file.toLowerCase());
      whole.add(file.toLowerCase());
      if (repeated) return "重复给出了整个文件内容";
      if (state === "file" && partial.has(file)) return "材料中只提供了片段，不能整体重写，请用 old/new 精确替换";
      if (state === "file" && current.length > 20000) return "文件较大，不能整体重写，请用 old/new 精确替换";
      return void next.set(file, text);
    }
    if (current === undefined) return "文件不存在，不能用替换方式修改；新文件请用 content 给出全文";
    if (typeof item.old !== "string" || !item.old) return "替换缺少 old 原文";
    const n = current.split(item.old).length - 1;
    if (n === 1) return void next.set(file, current.replace(item.old, () => item.new));
    return n ? "old 原文出现了 " + n + " 次，请包含更多上下文使其唯一"
      : "找不到 old 原文，请按材料中的当前内容逐字复制（含缩进和换行）" + (partial.has(file) ? "，old 不能跨越「⋯ 省略 ⋯」行" : "");
  };
  for (const item of proposed) {
    const problem = await judge(item?.path, item);
    if (problem) problems.push((item?.path || "（缺少路径）") + "：" + problem);
  }
  if (problems.length) throw new ChangeRejected(problems.join("\n").slice(0, 3000));
  for (const [path, content] of next) {
    const target = join(cwd, path);
    await mkdir(dirname(target), { recursive: true });
    check((await realpath(dirname(target))) === dirname(target), "目录包含链接");
    await writeFile(target, content, { flag: (await kind(cwd, path)) === "file" ? "w" : "wx" });
    created.add(path);
  }
  return [...next.keys()];
}

export const runsDir = () => join(home(), "runs");
// The Git index and working tree must still match the verified version.
export function verifyWorkspace(data, signal) {
  const cwd = data.workspace;
  check(typeof cwd === "string" && cwd, "缺少隔离副本");
  signal?.throwIfAborted();
  const inspect = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
    { cwd, env: env(), timeout: 10000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    check(inspect("write-tree") === data.codeVersion && !inspect("diff", "--no-ext-diff", "--name-only", "--") && !inspect("ls-files", "--others", "--"),
      "隔离副本已变更，原验证证据失效");
  } catch (e) {
    check(false, e.publicReason || "无法核验隔离副本，禁止验收");
  }
  return true;
}

// Removes copies of killed runs while nothing runs, except those a result points to.
export async function sweepRuns(results, running) {
  if (running) return [];
  const removed = [];
  for (const name of await readdir(runsDir()).catch(() => [])) {
    const dir = join(runsDir(), name);
    if (!/^job-\w+$/.test(name) || results.some((t) => typeof t === "string" && t.includes(dir))) continue;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    removed.push(name);
  }
  return removed;
}

export async function resolveImage({ cwd, policy, job, signal, progress, deps }) {
  const { level } = policy;
  // Resolve the dependency image against the actual clone (L4 may use a different
  // branch from the local checkout). Never charge a model to fix the test runner.
  let image = policy.image || defaultImage, dependencies = [];
  if (level >= 3 && !deps.test) {
    let hash;
    if ((await kind(cwd, "package.json")) === "file") {
      const manifest = await readFile(join(cwd, "package.json"), "utf8"), pkg = JSON.parse(manifest);
      dependencies = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
      if (dependencies.length && !policy.image && !process.env.AGENT_DESK_TEST_IMAGE)
        check(false, "项目声明了依赖，但未配置项目测试镜像。请先构建并选择匹配锁文件的测试镜像。");
      if (policy.image) {
        for (const lock of lockfiles) if ((await kind(cwd, lock)) === "file") {
          hash = depsHash(manifest, lock, await readFile(join(cwd, lock), "utf8"));
          break;
        }
        check(hash, "项目缺少 npm 锁文件，无法确认依赖镜像。请检查基线或配置自定义测试镜像");
        image = "agentdesk-test/" + job.projectId + ":" + hash;
      }
    }
    const format = hash ? '{{.Id}} {{index .Config.Labels "agentdesk.deps"}}' : "{{.Id}}";
    const info = await exec("docker", ["image", "inspect", "--format", format, "--", image],
      { env: env(), timeout: 15000, signal }).catch(() => null);
    signal.throwIfAborted();
    const [id, label] = info?.stdout.trim().split(" ") ?? [];
    check(/^sha256:[a-f0-9]{64}$/.test(id) && (!hash || hash === label), hash
      ? "Docker 不可用或测试镜像与当前依赖不匹配。请在「辅助配置」构建并选择 " + image
      : "Docker 不可用或镜像缺失");
    if (hash && image !== policy.image) progress("已切换到与当前锁文件匹配的项目镜像 " + image);
    image = id;
  }

  return { image, dependencies };
}

// L4/L5 delivery: push, pull request, auto-merge on a protected main, staging deploy and HTTPS check.
const sha40 = /^[a-f0-9]{40}$/, production = /prod|(?:^|[./_-])prd(?:[./_-]|$)/i;
const enable = "mutation($id: ID!, $sha: GitObjectID!) { enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: SQUASH}) { pullRequest { id } } }";
const must = (ok, message = "交付校验失败") => { if (!ok) throw new Error(message); };
export async function deliver({ cwd, branch, policy, signal, guard, progress, sha }, { run = exec, request = fetch, wait = sleep } = {}) {
  const { level, repo, base, workflow, verifyUrl } = policy, url = level === 5 && URL.parse(verifyUrl);
  must([4, 5].includes(level) && sha40.test(sha) && /^agentdesk\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(branch) &&
    /^[\w-]+\/[\w-][\w.-]*$/.test(repo) && /^[\w-][\w./-]*$/.test(base) && !production.test(repo) && !production.test(base) &&
    (level === 4 || (base === "main" && /^[\w-]+[\w.-]*\.ya?ml$/.test(workflow) && !production.test(workflow) &&
      url?.protocol === "https:" && !url.username && !url.password && !production.test(url.href))));
  const stop = AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)].filter(Boolean));
  const authorized = () => (must(!stop.aborted, "交付超时或已取消"), guard());
  async function cli(tool, ...args) {
    authorized();
    try {
      const { stdout } = await run(tool, args, { cwd, signal: stop, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" } });
      return tool === "gh" ? JSON.parse(stdout) : stdout.trim();
    } catch {
      must(false, tool + " 交付操作失败或超时");
    }
  }
  const gh = (path, ...args) => cli("gh", "api", "--hostname", "github.com", path, ...args);
  const api = (path, ...args) => gh("repos/" + repo + "/" + path, ...args);
  async function poll(read) {
    let result;
    while (!(result = await read())) try { await wait(10_000, undefined, { signal: stop }); } catch { must(false, "交付超时或已取消"); }
    return result;
  }
  async function protectedBase() {
    const info = await api("branches/" + base + "/protection"), checks = info.required_status_checks;
    must(info.enforce_admins?.enabled && (checks?.contexts?.length || checks?.checks?.length), "主分支须对所有人（含管理员）强制执行必需检查");
  }
  for (const flags of [[], ["--push"]]) must(isOrigin(await cli("git", "remote", "get-url", ...flags, "--all", "origin"), repo), "远程仓库与授权目标不符");
  must((await cli("git", "rev-parse", "HEAD")) === sha);
  if (level === 5) await protectedBase();
  progress("正在推送交付分支");
  await cli("git", "-c", "core.hooksPath=/dev/null", "push", "--no-follow-tags", "origin", sha + ":refs/heads/" + branch);
  const pr = await api("pulls", "-f", "title=AgentDesk delivery", "-f", "head=" + branch, "-f", "base=" + base,
    ...(level === 4 ? ["-F", "draft=true"] : []));
  const matches = (i) => i.head?.sha === sha && i.head.ref === branch && i.head.repo?.full_name === repo && i.base?.ref === base && i.base.repo?.full_name === repo;
  must(Number.isSafeInteger(pr.number) && pr.number > 0 && matches(pr));
  const link = "https://github.com/" + repo + "/pull/" + pr.number;
  if (level === 4) return "已创建 PR " + link;
  progress("已创建 PR " + link + "，正在核验合并条件");
  await protectedBase();
  must(pr.node_id);
  const enabled = await gh("graphql", "-f", "query=" + enable, "-f", "id=" + pr.node_id, "-f", "sha=" + sha);
  must(enabled.data?.enablePullRequestAutoMerge?.pullRequest?.id === pr.node_id);
  progress("已请求 GitHub 自动合并，停止等待不会撤销远端请求");
  const merged = await poll(async () => {
    const item = await api("pulls/" + pr.number);
    must(matches(item), "PR 来源或目标发生变化");
    if (!item.merged) return void must(item.state === "open" && item.auto_merge, "PR 已关闭或自动合并已停用");
    must(sha40.test(item.merge_commit_sha));
    return item.merge_commit_sha;
  });
  progress("已合并，等待对应提交的预发布部署");
  const runId = await poll(async () => {
    const { workflow_runs } = await api("actions/workflows/" + workflow + "/runs?branch=main&event=push&head_sha=" + merged);
    const d = workflow_runs.find((r) => r.head_sha === merged && r.head_branch === base && r.event === "push" && r.path === ".github/workflows/" + workflow);
    if (d?.status !== "completed") return;
    must(d.conclusion === "success" && Number.isSafeInteger(d.id) && d.id > 0, "预发布工作流未成功");
    return d.id;
  });
  const { jobs } = await api("actions/runs/" + runId + "/jobs?filter=latest&per_page=100");
  must(jobs.some((j) => /^deploy$/i.test(j.name) && j.conclusion === "success"), "未确认部署任务成功执行");
  authorized();
  try {
    const response = await request(verifyUrl, { redirect: "error", signal: AbortSignal.any([stop, AbortSignal.timeout(15_000)]) });
    await response.body?.cancel();
    must(response.ok);
  } catch {
    must(false, "预发布 HTTPS 验证失败");
  }
  authorized();
  return "已合并 " + link + "，预发布部署及 HTTPS 验证通过 https://github.com/" + repo + "/actions/runs/" + runId;
}
