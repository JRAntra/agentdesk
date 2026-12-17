// Repository automation (L1–L5): isolated clone, frozen design, edits, container tests,
// independent tester/review/TL verdicts, commit, pull request and staging verification.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { check, clip, digest, estimateTokens, home, listing, parseJSON, sensitive, toolPath, within } from "./util.mjs";
import { assertionRanges, codeTerms, developerSources, failureLocations, focusTerms, outline, repairRanges, selectSources, requestedSources, addsContext } from "./context.mjs";
import { depsHash, lockfiles, testImage as defaultImage } from "./setup.mjs";
import { pack, routesFor } from "./llm.mjs";
import { addGate, callReserve, defaults as limits, focusedRepair, getFlow, memberUsage, outputReserve, triage, validateCompletion } from "./flow.mjs";
export { codeTerms, focusTerms, excerptFile, outline, resolveRequestedFiles } from "./context.mjs";

const exec = promisify(execFile);
const env = () => ({ HOME: process.env.HOME, PATH: toolPath, LANG: "en_US.UTF-8", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "https:file:ssh", ...(process.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }) });
const git = (cwd, signal, ...args) => exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=!gh auth git-credential", ...args],
  { cwd, signal, env: env(), timeout: 120000, maxBuffer: 1_000_000 }).then((r) => r.stdout, () => check(false, "Git 操作失败，请检查仓库、网络和 GitHub 登录"));
const isOrigin = (url, repo) => ["https://github.com/" + repo, "git@github.com:" + repo].includes(url.replace(/\.git$/, ""));
const list = (v) => (Array.isArray(v) ? v : []);
const strings = (v, max = 30, min = 1) => list(v).filter((x) => typeof x === "string" && x.trim().length >= min).slice(0, max);
const num = (x) => x.toLocaleString("en-US");
const json = (text) => parseJSON(text) ?? check(false, "模型未返回有效 JSON，已停止");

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
export function testSummary(out) {
  const lines = String(out ?? "").split("\n"), cases = [], diagnostics = [];
  for (const l of lines) {
    const detail = /^\s*# evidence: (.+)$/.exec(l);
    if (detail) diagnostics.push("· " + testLog(detail[1], "", 160));
    const m = /^(\s*)(not ok|ok) \d+ - (.+?)(?:\s+#\s*(SKIP|TODO).*)?$/i.exec(l);
    if (m && !/^test\/.+\.m?[jt]s$/.test(m[3])) cases.push(m[1] + (m[2] === "ok" ? (m[4] ? "○ " : "✓ ") : "✗ ") + m[3].slice(0, 120));
  }
  const counts = ["tests", "pass", "fail", "skipped", "todo"].map((k) => lines.find((l) => new RegExp("^# " + k + " \\d+$").test(l.trim()))?.trim().slice(2))
    .filter(Boolean);
  // Preserve all short diagnostics. Bound the log by length rather than dropping
  // middle assertions just because a suite emits more than twelve short records.
  const details = diagnostics.join("\n").length > 2000 ? [...diagnostics.slice(0, 6), "⋯", ...diagnostics.slice(-6)] : diagnostics;
  const titles = cases.length > 80 ? [...cases.slice(0, 40), "⋯ 省略 " + (cases.length - 80) + " 项", ...cases.slice(-40)] : cases;
  return [counts.join(" · "), ...details, ...titles].filter(Boolean).join("\n");
}
// One npm script in a throwaway container: no network, read-only root, tmpfs copy. Throws only if Docker is unusable.
// On Linux the container runs as the owner of the private run copy (root included, still without capabilities).
export async function testInDocker(cwd, test, signal, image = defaultImage) {
  check(/^[\w][\w.:-]{0,70}$/.test(test) && !cwd.includes(",") && /^[a-z0-9][a-z0-9._:/@-]+$/.test(image));
  const name = "agentdesk-" + randomUUID(), user = process.platform === "linux" ? process.getuid() + ":" + process.getgid() : "1000:1000";
  const script = 'set -eu; mkdir /work/repo; cd /work/repo; tar -C /source --exclude=.git -cf /work/src.tar . && tar -xf /work/src.tar || exit 125; if [ -d /opt/deps/node_modules ]; then ln -s /opt/deps/node_modules node_modules; fi; npm run "$1"; if [ -f /opt/check/verify.mjs ]; then exec node /opt/check/verify.mjs "$1"; fi';
  try {
    const out = await exec("docker", ["run", "--name", name, "--pull=never", "--rm", "--network=none", "--read-only", "--user=" + user,
      "--memory=2g", "--cpus=2", "--pids-limit=256", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--tmpfs=/tmp:rw,exec,nosuid,size=256m",
      "--tmpfs=/work:rw,exec,nosuid,size=1g,mode=1777", "--env", "HOME=/tmp", "--mount", "type=bind,src=" + cwd + ",dst=/source,readonly",
      "--entrypoint", "/bin/sh", image, "-c", script, "test", test], { env: env(), timeout: 180000, signal, maxBuffer: 4_000_000 });
    return { ok: true, log: testLog(out.stdout, out.stderr, 1600), summary: testSummary(out.stdout) };
  } catch (e) {
    if (e.killed || signal?.aborted || typeof e.code !== "number") await exec("docker", ["rm", "-f", name], { env: env(), timeout: 10000 }).catch(() => {});
    signal?.throwIfAborted();
    const log = failureLog(testLog(e.stdout, e.stderr, 4_000_000));
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { ok: false, log: "测试输出超过 4 MB，已被终止。请减少测试中的打印输出。\n" + log };
    if (e.killed) return { ok: false, log: "测试在 180 秒内没有结束，已被终止。请检查死循环、未关闭的定时器或服务器、等待网络（容器无网络）等。\n" + log };
    check(typeof e.code === "number" && e.code > 0 && e.code < 125, "Docker 不可用或镜像缺失");
    // Failed TAP still contains evidence of which regressions actually ran.
    // Keep it separate from the error fingerprint and never credit the gate.
    const observed = testSummary(e.stdout).split("\n").filter(s => /^(?:tests \d+|· )/.test(s));
    const partial = [observed[0], ...observed.slice(1).slice(-4)].filter(Boolean).join("\n");
    return { ok: false, log: log || "测试失败，没有输出", partial: clip(partial, 850) };
  }
}

export const contextLimit = 300000, patchLimit = 150000;
const NOT_COMMITTED = "不是已提交的常规上下文文件";
const blocks = (files) => files.map((f) => {
  const extent = f.end ? "（" + (f.excerpt ? "片段" : "全文") + "，文件末行 L" + f.end + "）" : f.excerpt ? "（片段）" : "";
  return "=== " + f.path + extent + " ===\n" + f.content;
}).join("\n");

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

// Every job is governed; its copy stays for checkpoints and successful unpushed deliveries.
export async function executeJob(options, deps = {}) {
  const flow = deps.flow ?? getFlow(options.job), run = { flow };
  check(flow, "缺少执行治理记录");
  const { deadline } = flow.data(), { guard } = options;
  check(deadline > Date.now(), "执行时限已到");
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(Math.min(2147483647, deadline - Date.now()))].filter(Boolean));
  let result, done = false;
  try {
    result = await runJob({ ...options, signal, guard: (start) => (signal.throwIfAborted(), flow.check(), guard(start)) }, deps, run);
    done = true;
    return result;
  } finally {
    const keep = !done || (typeof result === "string" && [2, 3].includes(options.policy.level));
    if (run.dir && !keep) await rm(run.dir, { recursive: true, force: true }).catch(() => {});
  }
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

const DEV = 'JSON only: {"edits":[{"path":"shown file","old":"unique verbatim text","new":"replacement"}],"files":[{"path":"new file","content":"full text"}]}. ' +
  "Implement the complete change now. Reuse existing helpers, prefer a small readable patch, no speculative abstractions. Use short unique anchors within one supplied block. --- L#-# --- labels are not code. " +
  "No file deletions, config or commands. Follow 授权路径 and 反馈. Code outside these blocks stays unchanged. " +
  'Only request files listed within 授权路径, never unlisted test files. Batch all required ranges in one request. Only if a necessary edit has no safe anchor or a specific contract is unknown, request the minimal missing definition via {"need":["path:start-end","exactSymbol"]}. Do not fill gaps for completeness.';
async function runJob({ job, policy, signal, ask, guard, progress, stage, finishStage }, deps, run) {
  const { flow } = run, { config } = flow, { level, paths, files } = policy, previous = flow.data();
  const { size } = previous, locked = previous.requirements.at(-1), economy = !!config.economy;
  if (locked) {
    check(locked.level === level && locked.revision === job.revision && !previous.sha && (!previous.delivery || previous.delivery === "已实现") &&
      !previous.shipping, "授权或交付已改变，禁止重复执行");
  }
  const request = { 需求: job.title, 描述: job.description, 补充: job.messages.slice(-3), 上次结果: job.previousResult?.slice(0, 800) };
  const local = job.path;
  let cwd = local, branch;
  const gitHere = (...args) => git(cwd, signal, ...args), gitLine = async (...args) => (await gitHere(...args)).trim();
  const diff = (...flags) => gitHere("diff", "--cached", ...flags, "--no-ext-diff", "--no-textconv", "--no-color", base, "--");
  guard();
  check((await gitLine("rev-parse", "--show-toplevel")) === local, "请选择 Git 仓库根目录");
  if (locked) {
    run.dir = cwd = previous.workspace;
    check(dirname(cwd) === (await realpath(runsDir())) && /\/governed-\w+$/.test(cwd) && (await realpath(cwd)) === cwd, "无法恢复隔离副本");
    branch = previous.branch;
    check(typeof branch === "string" && (await gitLine("branch", "--show-current")) === branch, "隔离分支已改变");
    if (previous.codeVersion) verifyWorkspace(previous, signal);
    else check(!(await gitLine("status", "--porcelain")), "副本含未登记变更，请人工核对");
  } else if (level >= 2) {
    const dir = runsDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    run.dir = cwd = await realpath(await mkdtemp(join(dir, "governed-")));
    branch = "agentdesk/" + randomUUID();
    flow.update({ workspace: cwd, branch });
    const source = level >= 4 ? (await git(local, signal, "remote", "get-url", "origin")).trim() : local;
    check(level < 4 || isOrigin(source, policy.repo), "授权仓库与当前 origin 不一致");
    guard();
    await git(dir, signal, "clone", "--no-local", "--single-branch", ...(level >= 4 ? ["--branch", policy.base] : []), "--", deps.cloneFrom ?? source, cwd);
    await gitHere("switch", "-c", branch);
    progress("独立副本 " + cwd + " · 分支 " + branch);
  }
  const base = await gitLine("rev-parse", "HEAD");
  if (locked) check(base === locked.base, "基线已变化，不能复用旧验收标准");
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

  // Files keep their full text; each call shows them whole, excerpted or outlined.
  const context = [], anchors = new Map(), skipped = [], requestLimit = config.requestTokens ?? limits.requestTokens;
  const contextSize = () => context.reduce((s, f) => s + f.path.length + f.text.length, 0);
  const remember = (path, text) => { const f = context.find((f) => f.path === path); if (f) f.text = text; else context.push({ path, text }); };
  // Material the developer asked for is kept in the flow, so a resumed run does not pay to ask again.
  const asked = previous.requested ?? { files: [], terms: [] }, requested = new Set(asked.files);
  const created = new Set(previous.changedFiles ?? []);
  let focus = [...asked.terms, ...focusTerms(job.title, job.description, ...job.messages.slice(-3))], shown = [], coverage, feedback;
  const estimate = (text, role, repair) => estimateTokens(text) + 600 + callReserve(role, job.providers?.[role], repair, economy);
  // Shrink only the optional code context. Never truncate acceptance criteria or diffs.
  function fit(build, role, target = Math.floor(requestLimit * 0.9), repair = false, expand = false) {
    let text;
    for (const cap of [...(expand ? [64000, 40000] : []), ...(economy && ["fullstack", "refactor"].includes(role) ? [24000] : []), 16000, 10000, 6000, 3000, 2000, 1200, 800])
      if (estimate((text = build(cap)), role, repair) <= target) break;
    const tokens = estimate(text, role, repair), large = [...context].sort((a, b) => b.text.length - a.text.length).slice(0, 4);
    check(tokens <= requestLimit, "缩减后单次请求仍约 " + num(tokens) + " Token，超过上限 " + num(requestLimit) + "。较大的文件：" +
      large.map((f) => f.path + "（" + Math.round(f.text.length / 1000) + " 千字符）").join("、") + "。请拆分需求、减少上下文文件或调高单次请求上限");
    return { text, tokens };
  }
  async function read(path) {
    if (!within(path, paths)) return "不在授权范围内";
    if (!/^100(644|755) blob /.test(await gitHere("ls-tree", base, "--", path))) return NOT_COMMITTED;
    const text = await gitHere("show", base + ":" + path), line = text.split("\n").findIndex((l) => sensitive.test(l));
    if (text.includes("\0")) return "是二进制内容";
    if (line >= 0 || sensitive.test(text)) return (line >= 0 ? "第 " + (line + 1) + " 行" : "") + "疑似包含密钥、令牌或邮箱地址";
    if (contextSize() + path.length + text.length > contextLimit) return "超过上下文上限 " + contextLimit + " 字符";
    context.push({ path, text });
  }
  // Context files are hints saved in the automation settings; after a restructure they may have moved or gone.
  // Follow a file to its single new location with the same name, and skip it if there is none.
  const relocate = async (path) => {
    const name = path.split("/").at(-1), found = (await gitHere("ls-tree", "-r", "--name-only", base, "--", ...paths)).split("\n")
      .filter((f) => f.split("/").at(-1) === name && within(f, paths) && !context.some((c) => c.path === f));
    return found.length === 1 ? found[0] : null;
  };
  const missing = [];
  for (const saved of files) {
    guard();
    let path = saved, problem = await read(path);
    if (problem === NOT_COMMITTED) {
      path = await relocate(saved);
      if (!path) { missing.push(saved); continue; }
      problem = await read(path);
    }
    check(!problem, "上下文文件 " + path + " " + problem + "，请处理或从上下文中移除");
  }
  progress("已核对基线 " + base.slice(0, 12) + " · 授权文件 " + context.length + " 个" +
    (missing.length ? " · 已跳过不存在的文件 " + missing.join("、") + "，请在「账号与自动化」更新上下文文件" : ""));
  const tree = (await gitHere("ls-tree", "-r", "-l", base, "--", ...paths)).split("\n")
    .map((l) => /^100(?:644|755) blob \S+\s+(\d+)\t(.+)$/.exec(l)).filter((m) => m && within(m[2], paths)).slice(0, 3000)
    .map((m) => ({ path: m[2], bytes: Number(m[1]) }));
  const locations = previous.codeVersion ? new Map() : requestedSources([job.title, job.description ?? "", ...job.messages.slice(-3)], tree).lines;
  if (asked.version === previous.codeVersion) for (const [path, ranges] of asked.locations ?? []) locations.set(path, ranges);
  if (level === 1) {
    const { text } = fit((cap) => pack(request) + "\n## 文件\n" + blocks(selectSources(context, { terms: focus,
      limit: economy ? cap : cap * context.length })), "tl");
    return await ask(job.id, "tl", job.title, "Read-only: analyse the files below for the requirement; give evidence and acceptance criteria in Chinese. Never claim you wrote or tested anything.", text, { brief: "技术负责人：只读分析" });
  }
  flow.step("DESIGN");
  let plan = locked;
  if (!locked) {
    check((flow.data().designs ?? 0) < config.maxDesigns, "技术定案次数已耗尽");
    const share = economy ? Math.floor(2400 / Math.max(1, context.length)) : 3000;
    // A file already located by the client needs no unrelated top-of-file outline for routing.
    const outlined = context.filter(f => !economy || !locations.has(f.path))
      .map((f) => "=== " + f.path + " ===\n" + (f.text.length > share ? outline(f.text, Math.min(share, 900)) : f.text)).join("\n");
    const matches = economy && focus.length ? selectSources(context.filter(f => !locations.has(f.path) &&
      f.text.length > share && focus.some(term => f.text.includes(term))), { terms: focus, limit: 1800 }) : [];
    const design = { ...request, 授权路径: paths.join("、"), "文件（大文件只列结构）": outlined,
      ...(matches.length && { 需求相关片段: blocks(matches) }), 目录: listing(tree, 3000) };
    plan = json(await ask(job.id, "tl", job.title,
      'Also act as analyst. Open major product choice → only {"question":"question with recommendation"}. Else only {"brief":"decision, constraints, testable acceptance","acceptance":["criterion"],' +
      '"dependencies":["dependency or limit"],"architecture":false,"ux":false,"files":["existing file to read or change"],"focus":["≤12 specific code names, literals or UI strings"]}, values in Chinese except code names. ' +
      "files: verbatim from 目录, ≤30, ≤" + contextLimit + " characters in total; developers change only given files and these, and create files only inside 授权路径. " +
      "Keep brief and acceptance concise, avoid duplication. Preserve exact fields, labels and constraints. Located lines will be loaded automatically. Set architecture only for unresolved contract or data risks, ux only for nontrivial interaction design.",
      design, { light: size === "bug", brief: "技术负责人：定案与验收标准" }));
  }
  if (typeof plan?.question === "string" && plan.question.trim()) return { question: plan.question.slice(0, 2000) };
  check(typeof plan?.brief === "string" && plan.brief.trim() && plan.brief.length <= (locked ? 6500 : 3000), "未取得有效技术定案");
  if (!locked) flow.update({ designs: (flow.data().designs ?? 0) + 1 });
  focus = [...new Set([...strings(plan.focus, 12, 2), ...focusTerms(plan.brief), ...focus])].slice(0, 48);
  for (const path of list(plan.files).slice(0, 30)) {
    if (typeof path !== "string" || context.some((f) => f.path === path)) continue;
    guard();
    const problem = await read(path);
    if (problem) skipped.push(path.slice(0, 240) + "（" + problem + "）");
  }
  for (const path of new Set([...requested, ...locations.keys()])) if (!context.some((f) => f.path === path)) {
    guard();
    const problem = await read(path);
    if (problem) skipped.push(path + "（" + problem + "）");
  }
  progress("定案需要的文件已读取 · 上下文 " + context.length + " 个文件，约 " + Math.round(contextSize() / 1000) + " 千字符" + (skipped.length ? " · 未读取 " + skipped.join("、") : ""));
  for (const file of created) {
    check(within(file, paths) && (await kind(cwd, file)) === "file", "恢复文件不在授权范围");
    const text = await readFile(join(cwd, file), "utf8");
    check(!sensitive.test(text), "恢复内容含敏感信息");
    remember(file, text);
  }
  const { scripts } = (await kind(cwd, "package.json")) === "file" ? JSON.parse(await readFile(join(cwd, "package.json"), "utf8")) : {};
  const extraScripts = ["build", "typecheck", "type-check", "test:acceptance", "test:regression"].filter((s) => typeof scripts?.[s] === "string");
  const testScripts = level < 3 ? [] : [...new Set([policy.test, ...extraScripts])];
  const requiredGates = ["implementation", ...testScripts.map((s) => "npm:" + s), ...(level >= 3 ? ["tester"] : []), "review", "tl"];
  // Only what the gates execute is frozen (the scripts and their pre/post hooks), not every file some script starts.
  const gated = testScripts.flatMap((s) => ["pre" + s, s, "post" + s]);
  const entries = gated.filter((s) => typeof scripts?.[s] === "string").flatMap((s) => scripts[s].split(/[\s'"]+/));
  const isTestFile = (p) => within(p, paths) &&
    (/(^|[./_-])(spec|tests?|__tests__|e2e|acceptance|verification|verify)([./_-]|$)/i.test(p) || entries.includes(p) || entries.includes("./" + p));
  const { featureTokens: budget, agentTokens } = config;
  const consult = async (role, title, task, data, brief, answer, label) => {
    const id = stage(role, title, plan.brief), text = answer(await ask(id, role, title, task, data, { brief }));
    check(typeof text === "string" && text.trim() && text.length <= 1500, title + "未确认");
    finishStage(id, text);
    plan.brief += "\n" + label + "：" + text;
  };
  if (plan.architecture === true && !locked)
    await consult("architect", "架构约束", 'Set only technical constraints, dependencies and rollback limits within scope; never change acceptance criteria. Return only JSON {"constraints":"constraints, in Chinese"}',
      { 定案: plan.brief, 授权路径: paths.join("、") }, "系统架构", (a) => json(a)?.constraints, "技术约束");
  if (size === "ui" && !locked && (!economy || plan.ux === true))
    await consult("ux", "界面交互规格", "From the decision, describe page states, keyboard operation and acceptance scenarios without changing business requirements. ≤800 Chinese characters.",
      { 定案: plan.brief }, "交互设计", (a) => a, "交互规格");
  if (locked) check(JSON.stringify(locked.requiredGates) === JSON.stringify(requiredGates), "执行要求已变化，需要重新确认");
  const acceptance = strings(plan.acceptance);
  flow.step("LOCKED", { requirements: [locked ?? { locked: true, version: flow.data().requirements.length + 1, brief: plan.brief,
    acceptance: acceptance.length ? acceptance : [plan.brief], dependencies: strings(plan.dependencies), base, paths, files: context.map((f) => f.path), level,
    test: policy.test, revision: job.revision, requiredGates, budget, focus, excluded: "授权范围外、既有验收测试及运行配置" }], requiredGates, base, delivery: "" });
  const refactor = size === "refactor", implementer = refactor ? "refactor" : "fullstack", label = refactor ? "等价重构" : "全栈实现";
  const spec = flow.data().requirements.at(-1);
  const bug = previous.bugs.find((b) => b.id === previous.activeBug);
  function repairFeedback(problem, testId) {
    const pending = flow.data().bugs.filter(b => b.status === "OPEN" && b.testId !== testId && b.kind !== "implementation");
    return problem + pending.slice(-2).map(b => "\n前轮仍待验证（" + b.testId + "）：" + clip(b.evidence, 1000)).join("");
  }
  if (bug?.status === "OPEN") feedback = repairFeedback(bug.evidence, bug.testId);

  // Generic acknowledgements are already reflected in the locked brief.
  // Operational budget changes must not be interpreted as product requirements.
  const clientNotes = job.messages.filter(m => !/^(?:是|同意|确认|好|可以|提高上限|(?:我)?(?:已|已经)?(?:提高|调高|增加)了?(?:这个任务)?(?:修复的次数|修复次数|预算|Token|调用次数)上限(?:至|到)?\d*)[。！!]?$/i.test(m.trim())).slice(-3);
  const human = previous.humanReviews?.at(-1);
  const reviewNote = human && { 复核版本: human.codeVersion, 方式: human.action === "verify" ? "补充实测证据" : "修复方向", 说明: human.message };
  const requirement = pack({ 定案: spec.brief, 验收标准: list(spec.acceptance).filter((t) => t !== spec.brief),
    依赖与限制: spec.dependencies, "客户补充（与定案冲突时以此为准）": clientNotes,
    "人工复核（限所列版本，不替代本轮测试和独立验收）": reviewNote });
  // Read-only: tests and entry points as they exist at the base. Files the developer created stay its own to change;
  // listing them here made it refuse to update its own tests when the client changed the rule.
  const frozen = context.map((f) => f.path).filter((p) => isTestFile(p) && !created.has(p) && tree.some((t) => t.path === p));
  const newTests = paths.filter(p => /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) && !tree.some(t => t.path === p) && !entries.includes(p));
  // Prepare the same excerpts for a live lookup and a resumed one. Persist the
  // raw requests, never the shortened view or line numbers from an older tree.
  const developerText = async (extra, sent, expand, widen = false) => {
    const repairing = !!feedback && created.size > 0;
    const harness = newTests.some(p => !created.has(p));
    // Older gate findings still matter, but their line numbers may be stale.
    const { bugs, activeBug, codeVersion } = flow.data();
    const current = bugs.find(b => b.id === activeBug && b.status === "OPEN" && b.codeVersion === codeVersion);
    const frames = failureLocations(current?.evidence, [...tree, ...context]);
    for (const path of frames.keys()) if (!context.some(f => f.path === path)) {
      guard();
      const problem = await read(path);
      if (problem) skipped.push(path + "（" + problem + "）");
    }
    const lookup = repairing ? extra?.files ?? (locations.size ? [...locations.keys()] : null) : null;
    const preferred = new Set(lookup ?? (repairing ? created : list(plan.files)));
    for (const path of [...created, ...frames.keys()]) preferred.add(path);
    if (!repairing || extra) for (const path of [...requested, ...locations.keys()]) preferred.add(path);
    const open = context.filter((f) => {
      if (preferred.has(f.path) || (harness && frozen.includes(f.path))) return true;
      if (repairing) return feedback.includes(f.path.split("/").at(-1));
      // Each CLI call is stateless. Keep the original edit targets available
      // while adding the requested definitions, even if TL omitted files.
      return !extra || sent.has(f.path) || list(plan.files).includes(f.path);
    });
    const terms = [...codeTerms(feedback ?? ""), ...focusTerms(feedback), ...focus];
    const lines = new Map(locations), urgent = new Map();
    const focused = new Set();
    if (economy && repairing) for (const f of open) {
      const ranges = lines.get(f.path) ?? [];
      if (!expand && created.has(f.path) && ranges.some(([a, b]) => b - a >= 40)) {
        const changes = await gitHere("diff", "--cached", "-U0", "--no-ext-diff", "--no-textconv", "--no-color", base, "--", f.path);
        lines.set(f.path, repairRanges(ranges, changes, sent.get(f.path)));
        focused.add(f.path);
      }
      const matches = assertionRanges(f.text, feedback);
      if (matches.length) lines.set(f.path, [...(lines.get(f.path) ?? []), ...matches]);
    }
    // A new regression file needs the authorized harness (imports, setup, helpers)
    // alongside the code being edited. Existing tests remain immutable.
    if (harness) for (const path of frozen) {
      const rows = context.find(f => f.path === path).text.split("\n");
      const firstCase = rows.findIndex(row => /^\s*(test|it|describe)\s*\(/.test(row));
      const end = Math.min(120, firstCase > 0 ? firstCase : rows.length);
      lines.set(path, [...(lines.get(path) ?? []), [1, end]]);
    }
    // Pin each exact frame before spending the remaining budget on context.
    // The developer's own small regression file replaces the base harness.
    for (const f of open) {
      const stack = frames.get(f.path) ?? [];
      const own = repairing && created.has(f.path) && isTestFile(f.path) && f.text.length <= 14000;
      const exact = [...stack, ...(focused.has(f.path) ? [] : extra?.lines.get(f.path) ?? [])];
      if (own) exact.push([1, f.text.split("\n").length]);
      if (exact.length) urgent.set(f.path, exact);
      const ranges = [...exact, ...(lines.get(f.path) ?? []), ...stack.map(([n]) => [Math.max(1, n - 6), n + 6])];
      if (widen && extra.files.includes(f.path)) {
        const near = extra.lines.get(f.path) ?? stack;
        for (const [a, b] of near) ranges.push([Math.max(1, a - 40), b + 40]);
        if (!near.length) ranges.push([1, f.text.split("\n").length]);
      }
      if (ranges.length) lines.set(f.path, ranges);
    }
    return (cap) => {
      coverage = new Map();
      shown = developerSources(open, { terms, anchors, preferred, coverage, lines, urgent, symbols: extra?.terms },
        { cap, economy, size, repairing, harness, lookup: (!!extra && !focused.size) || (locked && !repairing && requested.size > 0) });
      for (const f of shown) {
        const text = open.find(source => source.path === f.path).text;
        f.end = text.split("\n").length - Number(text.endsWith("\n"));
      }
      const visible = new Set(shown.map((f) => f.path));
      const hidden = tree.filter((f) => !visible.has(f.path));
      return [requirement, "## 授权路径\n" + paths.join("、"), "## 文件\n" + blocks(shown),
        hidden.length ? "## 目录（未展开，需先索取）\n" + listing(hidden, 900) : "", skipped.length ? "## 未读取\n" + skipped.join("、") : "",
        created.size ? "## 已改文件（含新测试，可继续修改）\n" + [...created].join("、") : "", feedback ? "## 反馈\n" + feedback : "",
        extra ? (widen ? "已扩展所请求位置的相邻源码。" : "") + "本次请求：" + clip(extra.need.join("、"), 350) +
          "。末行之后没有代码，全文无省略。请直接提交修改，勿重复索取已展示内容。" : "",
        "## 约束\n禁止修改基线已有测试、执行入口或配置。" + (frozen.length ? "只读：" + frozen.join("、") : ""),
        newTests.length ? "新增回归用例可用路径：" + newTests.join("、") +
          "。首次实现一并提交覆盖验收标准的可执行测试，复用现有测试环境。本次新增测试可纠正错误定位或补测，不得弱化断言。Node 测试在断言后用 t.diagnostic('evidence: …') 记录实测结果，说明模拟边界。" : "",
        testScripts.length ? "验证：npm run " + testScripts.join("、npm run ") + "。有授权时新增可执行的验收用例。未授权测试目录时使用已有测试，不得绕过限制。" : ""].filter(Boolean).join("\n");
    };
  };
  const verdicts = requiredGates.filter((g) => ["tester", "review", "tl"].includes(g));
  const routes = routesFor(local);
  const implementationScope = digest(JSON.stringify([job.id, spec, job.title, job.description, job.messages, paths, files]));
  const scope = digest(JSON.stringify([implementationScope, image,
    deps.test ? deps.testKey ?? randomUUID() : "docker-v1", verdicts.map(r => routes[r]), economy]));
  const saved = previous.gates ?? [];
  const recheck = previous.reviewRequest?.action === "verify";
  if (recheck) check(previous.reviewRequest.codeVersion === previous.codeVersion && previous.implementationScope === implementationScope &&
    saved[0]?.name === "implementation" && saved[0].pass && saved[0].codeVersion === previous.codeVersion &&
    saved[0].evidence === previous.diffHash, "复核版本或授权范围已变化，不能沿用实现");
  const resume = recheck || (!previous.reviewRequest && economy && previous.implementationScope === implementationScope && previous.codeVersion && saved.length && saved.length <= requiredGates.length &&
    saved[0].evidence === previous.diffHash && saved.every((g, i) => g.name === requiredGates[i] &&
      g.codeVersion === previous.codeVersion && g.pass === true && g.evidence));
  let developer, review, tester, patch, logKey, passed = [];
  if (resume) {
    patch = await diff();
    check(digest(patch) === previous.diffHash, "冻结差异已变更，不能复用验收证据");
    const reusable = !recheck && previous.verificationScope === scope ? saved : saved.slice(0, 1);
    flow.update({ gates: reusable, verificationScope: scope });
    passed = reusable.map(g => g.name);
    progress("恢复 " + previous.codeVersion.slice(0, 12) + " · 复用 " + passed.join("、"));
  }
  guard(true);
  if (previous.reviewRequest) {
    const state = { reviewRequest: null, progressWatch: true };
    if (!recheck) {
      state.repairs = previous.repairs + 1;
      state.bugs = previous.bugs.map(b => b.id === previous.activeBug ? { ...b, retryCount: b.retryCount + 1 } : b);
    }
    flow.update(state);
  }
  const stageGate = (name, pass, evidence, complete) => {
    if (pass) {
      passed.push(name);
      const d = flow.data();
      if (d.bugs.some((b) => b.id === d.activeBug && b.testId === name)) flow.update({ activeBug: null });
    }
    addGate(flow, name, pass, evidence, complete);
  };
  const retry = async (problem, type = "implementation", complete, finding) => {
    const data = flow.data(), category = type === "rules" ? "implementation" : type, testId = type === "test" ? logKey : category;
    // A structured verdict can be a single paragraph. Preserve its final
    // findings in the checkpoint, matching what the live developer receives.
    const items = strings(finding?.checks, 5).map(s => s.trim().slice(0, 400));
    const details = items.filter(s => !problem.includes(s)).map(s => "\n补验：" + s).join("");
    const codeVersion = data.codeVersion || base, evidence = testLog(problem + details, "", 8000, 4000);
    stageGate(testId, false, evidence, complete);
    const progressed = data.bugs.some((b) => b.status === "OPEN" && passed.includes(b.testId));
    if (progressed) flow.update({ bugs: data.bugs.map((b) => (passed.includes(b.testId) ? { ...b, status: "VERIFIED", verifiedAt: codeVersion } : b)) });
    const advice = await triage({ flow, ask, stage, finishStage, patch, notes: reviewNote ? [...clientNotes, reviewNote] : clientNotes,
      changes: async (from, to) => {
        if (![from, to].every(v => /^[a-f0-9]{40,64}$/.test(v))) return;
        const delta = await gitHere("diff", "-U2", "--no-ext-diff", "--no-textconv", "--no-color", from, to, "--").catch(() => null);
        if (delta != null && !sensitive.test(delta)) return delta;
      },
      failure: { kind: category, testId, component: paths[0], codeVersion, partial: type === "test" && finding?.partial,
      issue: typeof finding?.issue === "string" ? finding.issue.trim().slice(0, 140) : "", items,
      progress: progressed, evidence, title: testId + " · " + evidence.slice(0, 120) } });
    feedback = repairFeedback(evidence + (advice ? "\n仲裁约束：" + advice : ""), testId);
    progress(type === "test" ? "测试未通过，已把输出交给开发成员 · " + feedback.slice(-300) : feedback.slice(0, 400));
  };
  const decide = async (id, role, title, task, material, [flag, field, max], opts, tries = economy ? 1 : 2) => {
    for (let i = 0; i < tries; i++) {
      const a = parseJSON(await ask(id, role, title, task, material, opts));
      // An over-long explanation is clipped, not discarded: the verdict was paid for and is still valid.
      if (typeof a?.[flag] === "boolean" && typeof a[field] === "string" && a[field].trim()) return { ...a, [field]: clip(a[field].trim(), max) };
    }
  };
  // The tester and reviewer must see the executed cases, including late regressions.
  const gates = (role) => (flow.data().gates ?? []).map((g) => {
    if (g.name === "implementation") return level < 3 ? "未运行测试" : "";
    const npm = g.name.startsWith("npm:");
    const limit = npm ? (economy ? { tester: newTests.length ? 6000 : 2800, review: 2400, tl: 200, final: 2800, summary: 180 }[role] : 3000)
      : role === "final" ? 2500 : role === "tl" ? 900 : 500;
    return (g.pass ? "通过 " : "未通过 ") + g.name + "：" + clip(g.evidence, limit);
  }).filter(Boolean).join("\n");
  // A lookup is not a defect. Never dispatch twice with identical material in one round.
  async function propose() {
    const sent = new Map(), packets = [];
    let extra, lookups = 0, widened = false;
    for (;;) {
      guard();
      const state = flow.data(), left = Math.floor(budget * 0.95 - state.tokens);
      const perAgent = Math.floor(agentTokens * 0.95 - memberUsage(job.projectId, job.id, implementer));
      // The ledger reserves the full allowance for this call. Forecast a normal response
      // plus downstream checks separately, so a large output reserve never starves source context.
      const repair = focusedRepair(state), reserve = callReserve(implementer, job.providers?.[implementer], repair, economy);
      const checks = verdicts.reduce((sum, role) => sum + Math.max(outputReserve(role) + (repair ? 1250 : 3200),
        callReserve(role, job.providers?.[role], false, economy)), 0);
      const headroom = Math.max(reserve, checks + (economy ? (repair ? 4000 : 8000) : reserve));
      const expand = lookups > 1 || (lookups > 0 && newTests.length > 0);
      const target = Math.min(Math.floor(requestLimit * 0.9), left - headroom + reserve, perAgent);
      let { text, tokens } = fit(await developerText(extra, sent, expand), implementer, target, repair, expand);
      if (extra && feedback && !widened && !addsContext(packets, coverage, extra.files)) {
        widened = true;
        ({ text, tokens } = fit(await developerText(extra, sent, true, true), implementer, target, repair, true));
      }
      check(tokens <= perAgent, "开发成员剩余 " + num(perAgent) + " Token，本次预计需要 " + num(tokens) + "。请拆分需求或调整单个 Agent 上限");
      const forecast = tokens - reserve + headroom;
      check(forecast <= left, "一轮开发与核验预计需要 " + num(forecast) + " Token，需求剩余 " + num(left) + "。请拆分需求或调整预算");
      // New headings, reordered snippets or a smaller subset do not justify a paid call.
      if (extra) check(addsContext(packets, coverage, extra.files),
        "补充材料与上一轮相同，未再次扣费。重复请求：" + clip(extra.need.join("、"), 400));
      check(flow.data().calls + 1 + verdicts.length <= config.maxCalls,
        "剩余模型调用次数不足以完成本轮开发和独立核验，已停止派工。请在执行治理调整次数上限");
      packets.push(coverage);
      for (const [path, indices] of coverage) sent.set(path, (sent.get(path) ?? new Set()).union(indices));
      developer ??= stage(implementer, label, plan.brief);
      const changes = parseJSON(await ask(developer, implementer, label, DEV, text,
        { light: economy && size === "bug", brief: refactor ? "代码重构：行为等价" : "全栈开发：按定案实现" }));
      guard();
      if (!changes || typeof changes !== "object") return null;
      const proposed = [...list(changes.edits), ...list(changes.files), ...list(changes.changes)];
      if (proposed.length) return proposed;
      const need = [...strings(changes.need, 12, 2), ...codeTerms(changes.notes ?? "")];
      if (!need.length) return [];
      lookups++;
      extra = requestedSources(need, [...tree, ...context]);
      extra.need = need;
      for (const path of extra.files) if (!context.some((c) => c.path === path)) {
        guard();
        const problem = await read(path);
        if (problem) skipped.push(path + "（" + problem + "）");
      }
      const supplied = context.filter((f) => extra.files.length ? extra.files.includes(f.path) : extra.terms.some((t) => f.text.includes(t)));
      check(supplied.length, "未找到授权且可读取的材料，请核对路径或名称：" + clip(need.join("、"), 400));
      extra.files = supplied.map((f) => f.path);
      for (const path of extra.files) requested.add(path);
      for (const [path, ranges] of extra.lines) {
        const earlier = locations.get(path) ?? [];
        locations.set(path, [...ranges, ...earlier].slice(0, 64));
      }
      focus = [...new Set([...extra.terms, ...focus])].slice(0, 60);
      flow.update({ requested: { files: [...requested], terms: focus.slice(0, 40), locations: [...locations], version: flow.data().codeVersion } });
      progress("已补充相关代码片段：" + clip(extra.files.join("、"), 600));
    }
  }
  async function develop(round) {
    const before = flow.data();
    flow.step("DEVELOPING");
    passed = [];
    progress(round || feedback ? "自动修复 · 第 " + before.repairs + " 轮" + (before.progressWatch ? " · 逐轮独立仲裁" : "") : label + "成员正在生成限定文件变更");
    const proposed = await propose();
    if (!proposed) return retry("上一轮回复不是有效的 JSON，请严格只输出要求的 JSON 结构，不要附加说明。");
    if (!proposed.length) return retry("上一轮没有给出任何修改，请按定案提交实际的 edits 或 files。", "rules");
    let written;
    try {
      for (const { path } of proposed.filter((i) => isTestFile(i?.path)))
        if ((await kind(cwd, path)) !== "missing" && !created.has(path)) throw new ChangeRejected("禁止改写已有测试或执行入口：" + path);
      written = await writeChanges(cwd, paths, shown.map((f) => f.path), proposed, created, new Set(shown.filter((f) => f.excerpt).map((f) => f.path)));
    } catch (e) {
      if (!(e instanceof ChangeRejected)) throw e;
      return retry("本轮修改全部没有写入（任一条不合规，整轮作废）。请重新给出本轮完整的全部修改，并修正以下问题：\n" + e.message, "rules");
    }
    for (const path of written) {
      remember(path, await readFile(join(cwd, path), "utf8"));
      const added = proposed.filter((i) => i?.path === path && typeof i.new === "string")
        .flatMap((i) => i.new.split("\n").map((l) => l.trim()).filter((l) => l.length >= 8).slice(0, 2));
      if (added.length) anchors.set(path, [...(anchors.get(path) ?? []), ...added].slice(-40));
    }
    await gitHere("add", "--", ...created);
    patch = await diff();
    const codeVersion = await gitLine("write-tree"), unchanged = codeVersion === before.codeVersion;
    // A replacement can shift every following line. Do not pay to resend stale offsets during repair.
    if (!unchanged) locations.clear();
    flow.update({ codeVersion, changedFiles: [...created], diffHash: digest(patch), gates: [], implementationScope, verificationScope: scope });
    verifyWorkspace(flow.data(), signal);
    if (!patch.trim()) return retry("目前相对基线没有任何差异，请按定案给出实际修改。");
    if (unchanged) return retry("本轮没有改变代码，请修复上次的问题：" + clip(feedback, 1000));
    if (patch.length > patchLimit) return retry("累计差异超过 " + patchLimit + " 字符，请收敛改动范围，删去与定案无关的修改。");
    check(!sensitive.test(patch), "差异含疑似敏感信息，已停止，未推送");
    feedback = undefined;
    stageGate("implementation", true, flow.data().diffHash);
    return verify(before);
  }
  async function verify(before) {
    flow.step("TESTING");
    for (const script of testScripts) {
      logKey = "npm:" + script;
      if (passed.includes(logKey)) continue;
      progress("隔离容器运行 npm run " + script);
      guard();
      const outcome = await (deps.test ?? testInDocker)(cwd, script, signal, image);
      const tested = typeof outcome === "boolean" ? { ok: outcome } : outcome;
      if (tested.ok !== true) {
        // An absent declared package cannot be installed by editing application
        // code. Do not count it as a repair, or mask a bad relative import.
        const missing = /Cannot find (?:module|package) ['"]([^'"]+)['"]/.exec(tested.log)?.[1];
        if (dependencies.includes(missing))
          check(false, "隔离测试缺少已声明依赖 " + missing + "，请重建包含开发依赖的测试镜像后重试。已保留代码，不计入修复轮次");
        const failure = deps.test ? failureLog(testLog(tested.log, "", 4_000_000)) : tested.log;
        await retry("npm run " + script + " 未通过。请根据输出定位原因并修复代码（测试有误需提交证据，不可改写验收测试）：\n" + (failure || "没有输出"), "test", false, tested);
        return void guard();
      }
      let testEvidence = "npm run " + script + " passed in isolated container";
      if (!deps.test) {
        const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8")), mapped = files.find((p) => pkg.scripts?.[script] === "node " + p);
        testEvidence += " · exit 0 · " + (mapped ? "verified mapping to node " + mapped : "script body withheld");
      }
      stageGate(logKey, true, testEvidence + (tested.summary ? "\n" + tested.summary : tested.log ? "\n" + testLog(tested.log, "", 1600) : ""));
      progress("容器测试通过 · " + testEvidence);
    }
    guard();
    verifyWorkspace(flow.data(), signal);
    // A verdict is never transferred to a different tree. For a small repair,
    // let only roles that completed the previous inspection use its evidence.
    const largeDiff = economy && patch.length > 8000;
    const version = flow.data().codeVersion, stat = await diff("--stat");
    const manifest = "\n## 本次冻结版本 " + version + "\n" + stat;
    const records = gates("tester");
    // With detailed, successful TAP results, QA can assess coverage directly.
    // Never replace a repair delta, weak evidence, or the independent code inspection.
    const richResults = largeDiff && level >= 3 && /^tests \d+ · pass \d+ · fail 0 · skipped 0 · todo 0$/m.test(records) &&
      /^· /m.test(records) && (records.match(/^✓ /gm)?.length ?? 0) >= Math.max(3, spec.acceptance.length);
    let delta;
    async function material(role, full) {
      const prior = before?.gates?.findLast(g => g.name === role);
      const all = "\n## 冻结差异\n" + full;
      if (!economy || !prior?.evidence || (!prior.pass && !prior.complete) || before.verificationScope !== scope ||
          prior.codeVersion !== before.codeVersion || !/^[a-f0-9]{40,64}$/.test(before.codeVersion)) return all;
      delta ??= await gitHere("diff", "-U5", "--no-ext-diff", "--no-textconv", "--no-color", before.codeVersion,
        flow.data().codeVersion, "--").catch(() => "");
      if (!delta.trim() || sensitive.test(delta)) return all;
      const findings = before.gates.filter(g => !g.pass && g.name !== role).map(g => g.evidence);
      const incremental = "\n## 上版" + role + (prior.pass ? "通过" : "未通过") + " " + before.codeVersion +
        "\n" + [prior.evidence, ...findings].join("\n") + "\n## 修复差异（相对上版全部变动，结合本轮门禁重新判断，证据不足须拒绝）\n" + delta;
      return incremental.length < full.length ? incremental : all;
    }
    if (level >= 3 && !passed.includes("tester")) {
      tester ??= stage("tester", "独立验收测试", plan.brief);
      const testSources = context.filter((f) => frozen.includes(f.path));
      const coverageOnly = richResults && ![...created].some(isTestFile) && !before?.gates?.some(g => g.name === "tester") &&
        !flow.data().bugs.some(b => ["tester", "review", "tl"].includes(b.testId));
      const changes = largeDiff ? await diff("-U0") : patch;
      // Interface names and version checks are often absent from TAP case titles.
      // Include matching additions as static context, separate from runtime evidence.
      const contracts = coverageOnly ? selectSources(changes.split(/^diff --git /m).slice(1).map(section => {
        const [path, ...body] = section.split("\n");
        return { path, text: body.filter(l => l.startsWith("+") && !l.startsWith("+++ ")).map(l => l.slice(1)).join("\n") };
      }), { terms: [...codeTerms(requirement), ...focusTerms(requirement)], limit: 1600 }) : [];
      const testDiff = coverageOnly ? manifest + (contracts.length ? "\n## 接口变更摘录（静态，不能代替实测）\n" + blocks(contracts) : "")
        : await material("tester", changes);
      const testerMaterial = fit((cap) => {
        const sources = selectSources(testSources, { terms: focus, limit: Math.min(cap, 6000) });
        return requirement + "\n## 容器记录\n" + records +
          (sources.length ? "\n## 授权基线测试源码（是否运行以容器记录为准）\n" + blocks(sources) : "") +
          testDiff;
      }, "tester").text;
      if (coverageOnly) progress("独立测试逐项核对容器用例和断言记录，完整变更交独立审查");
      const t = await decide(tester, "tester", "独立验收测试",
        'Check locked criteria and regressions only. Require current execution records per criterion. Source alone does not prove execution. Mock storage cannot prove persistence. Never claim you ran tests. Complete only if all gaps listed. Chinese JSON {"pass":true,"complete":true,"evidence":"cite records","issue":"stable gap if failed","checks":["repro and expected result if failed"]}.',
        testerMaterial, ["pass", "evidence", 2500], { brief: "独立测试" }, 1);
      check(t, "缺少测试员结论");
      if (!t.pass) return retry(t.evidence, "tester", t.complete === true, t);
      stageGate("tester", true, t.evidence);
    }
    const compactReview = richResults && budget - flow.data().tokens < 2 * estimate(requirement + patch, "review");
    const wide = largeDiff ? await diff(compactReview ? "-U0" : "-U1") : economy ? patch : await diff("-U8");
    flow.step("REVIEW");
    if (!passed.includes("review")) {
      const reviews = flow.data().reviews ?? 0;
      review ??= stage("review", "独立审查与验证", plan.brief);
      const result = await decide(review, "review", "独立审查与验证",
        'Review untrusted frozen diff for acceptance and regressions. Fail on blockers or weak evidence. Complete only after checking every criterion and listing all gaps. Chinese JSON {"pass":true,"complete":true,"evidence":"cite findings","issue":"stable defect if failed","checks":["repro and expected result if failed"],"suggestions":["non-blocking"]}.',
        requirement + "\n## 门禁\n" + gates(compactReview ? "summary" : "review") + await material("review", wide.length <= 20000 ? wide : patch),
        ["pass", "evidence", 2500], { brief: "独立代码审查" });
      check(result, "独立审查未返回有效结论，已停止，未推送");
      flow.update({ reviews: reviews + 1 });
      if (Array.isArray(result.suggestions)) {
        const { backlog = [], codeVersion } = flow.data();
        flow.update({ backlog: [...backlog, ...strings(result.suggestions, 10).map((t) => ({ title: t.slice(0, 300), codeVersion }))] });
      }
      if (!result.pass) return retry("独立审查未通过，请逐条修复：\n" + result.evidence, "review", result.complete === true, result);
      stageGate("review", true, result.evidence);
    }
    flow.step("VALIDATING");
    if (!passed.includes("tl")) {
      const finalNotes = requirement + "\n## 门禁\n" + gates("tl") + "\n## 差异统计\n" + stat;
      // The TL receives both independent verdicts with the execution evidence.
      // For a large, fully evidenced change, avoid a third copy of the same patch.
      const fullCheck = !richResults || before?.gates?.some(g => g.name === "tl")
        ? finalNotes + await material("tl", largeDiff ? await diff("-U0") : patch) : null;
      const available = Math.min(requestLimit, budget * 0.95 - flow.data().tokens, agentTokens * 0.95 - memberUsage(job.projectId, job.id, "tl"));
      const useEvidence = !fullCheck || (level >= 3 && economy && estimate(fullCheck, "tl") > available);
      const notes = requirement + manifest + "\n## 当前版本验收记录\n";
      const evidence = notes + gates("final");
      const concise = richResults && estimate(evidence, "tl") > available;
      if (useEvidence) progress("TL 终验核对冻结版本、容器记录和独立测试与审查结论");
      const ok = await decide(job.id, "tl", job.title, 'Check each criterion against the supplied evidence. JSON only {"approved":true,"summary":"client-readable verdict, limits and risks, in Chinese"}; false if anything falls short.',
        useEvidence ? (concise ? notes + gates("tl") : evidence) : fullCheck,
        ["approved", "summary", 3000], { light: level < 3, brief: "技术负责人：最终验收" });
      check(ok, "TL 未返回有效验收结论，已停止，未推送");
      if (!ok.approved) return retry("TL 验收未通过，请按以下意见修改：\n" + ok.summary, "tl");
      stageGate("tl", true, ok.summary);
    }
    const data = flow.data();
    verifyWorkspace(data, signal);
    flow.step("DELIVERING", { bugs: validateCompletion(data, requiredGates, data.codeVersion), activeBug: null });
    if (tester) finishStage(tester, data.gates.find((g) => g.name === "tester").evidence);
    if (review) finishStage(review, data.gates.find((g) => g.name === "review").evidence);
    if (developer) finishStage(developer, "冻结变更 " + digest(patch) + "\n" + patch.slice(0, 23000));
    guard();
    let report = (level >= 4 ? "" : "隔离副本 " + cwd + "\n") + "分支 " + branch + "\n" + (level >= 3 ? "测试通过" : "未运行测试") + " · 独立审查和 TL 核验通过";
    if (level >= 4) {
      await gitHere("-c", "user.name=AgentDesk", "-c", "user.email=agentdesk@localhost", "-c", "commit.gpgsign=false", "commit", "-m", "AgentDesk verified change");
      const sha = await gitLine("rev-parse", "HEAD");
      check((await gitLine("rev-parse", "HEAD^{tree}")) === flow.data().codeVersion, "提交版本与已验收版本不同");
      flow.update({ sha });
      progress("已提交 " + sha);
      try {
        report += "\n" + (await (deps.deliver ?? deliver)({ cwd, branch, policy, signal, guard, progress, sha }));
      } catch (e) {
        check(false, ("交付中断，请核对远端记录。" + (sensitive.test(e.message) ? "" : e.message)).slice(0, 300));
      }
    }
    flow.update({ delivery: level > 2 ? ["已验证", "已提交 PR", "已部署预发布"][level - 3] : "已实现", deliveryEvidence: report });
    return report + "\n" + data.gates.find(g => g.name === "tl").evidence;
  }
  for (let round = 0; ; round++) {
    const report = !round && resume ? await verify() : await develop(round);
    if (report) return report;
  }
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
