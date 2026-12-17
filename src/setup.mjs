// 辅助配置 and repositories. The model never supplies a command: a step runs one fixed action the owner allows.
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { cmd, digest, git, listing, parseJSON, projectId, safePath, sensitive, toolPath, within } from "./util.mjs";
import { delegate, problem, routesFor } from "./llm.mjs";

// Test suites often call git (this repository's do), so project images start from the full Node image, which has
// git and build tools. Bump recipe when the Dockerfile changes: it is part of the image name, so an older image
// shows up as needing a rebuild.
const recipe = "2-git", projectBase = "node:22-bookworm";
const baseImage = "node:22-bookworm-slim", budget = 60000;
export const lockfiles = ["npm-shrinkwrap.json", "package-lock.json"];
export const depsHash = (manifest, lock, text) => digest([manifest, lock, text, recipe].join("\0")).slice(0, 12);
export const testImage = process.env.AGENT_DESK_TEST_IMAGE || baseImage;
const production = /prod|(?:^|[./_-])prd(?:[./_-]|$)/i, unsafe = (u) => production.test(u) || /localhost/i.test(u);
const bare = (u) => u?.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash;
const str = (v) => (typeof v === "string" ? v : "");
const out = (r) => (r.ok ? r.out.trim() : "");
const gits = (path, ...a) => Promise.all(a.map((c) => git(path, ...c.split(" "))));
const gh = (path, method = "GET", body) =>
  cmd("gh", ["api", "--hostname", "github.com", "-X", method, path, ...(body ? ["--input", "-"] : [])], { input: body && JSON.stringify(body) });
const ghJSON = (path) => gh(path).then((r) => ({ ...r, data: r.ok ? parseJSON(r.out) : undefined }));
const ghAuth = () => cmd("gh", ["auth", "status", "--hostname", "github.com"]);
const docker = (...a) => cmd("docker", a, { timeout: 15000 });
const open = (...a) => cmd("/usr/bin/open", a, { timeout: 30000 });
const routes = (path) => { try { return routesFor(path); } catch { return {}; } };
const deploys = (g) => (g.workflows ?? []).filter((w) => w.deploy && w.push && w.main);
const absolute = (p) => typeof p === "string" && isAbsolute(p) && p.length <= 1024;
async function realDir(p) {
  try { const real = realpathSync(p); return (await stat(real)).isDirectory() ? real : ""; } catch { return ""; }
}

export const githubRepo = (url) =>
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w-][\w.-]*?)(?:\.git)?\/?$/.exec(url.trim())?.[1] ?? "";
export function readWorkflow(file, text) {
  const [head, jobs = ""] = text.split(/^jobs:\s*$/m), url = /^\s+url:\s*['"]?(https:\/\/[^\s'"#]+)/m.exec(text)?.[1] ?? "";
  return { file, deploy: /^ {2}deploy:\s*$/m.test(jobs), push: /^on:[\s\S]*?\bpush\b/m.test(text), main: /\bmain\b/.test(head),
    url: unsafe(url) ? "" : url };
}
async function gitFacts(path) {
  const [top, head, status, branch, origin, tree, manifest, ...locks] = await gits(path, "rev-parse --show-toplevel",
    "rev-parse --verify HEAD", "status --porcelain", "symbolic-ref --short HEAD", "remote get-url origin", "ls-tree -r -l HEAD",
    "show HEAD:package.json", ...lockfiles.map((l) => "show HEAD:" + l));
  if (out(top) !== path) return { root: false };
  const pkg = parseJSON(manifest.out), i = locks.findIndex((l) => l.ok), workflows = [];
  const f = { root: true, commit: head.ok, dirty: out(status).split("\n").filter(Boolean).length, branch: out(branch),
    repo: githubRepo(out(origin)), files: [], scripts: {}, lockfile: "", workspaces: !!pkg?.workspaces,
    dependencies: Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies }).length };
  for (const [, size, file] of out(tree).matchAll(/^(?:100644|100755) blob [0-9a-f]+\s+(\d+)\t(.+)$/gm))
    if (/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(file)) workflows.push(file);
    else if (safePath(file) && f.files.length < 2000) f.files.push({ path: file, size: Number(size) });
  for (const [name, body] of Object.entries(pkg?.scripts ?? {}))
    if (/^\w[\w.:-]{0,70}$/.test(name) && typeof body === "string") f.scripts[name] = sensitive.test(body) ? "" : body.slice(0, 160);
  if (i >= 0) Object.assign(f, { lockfile: lockfiles[i], deps: [manifest.out, locks[i].out],
    depsHash: depsHash(manifest.out, lockfiles[i], locks[i].out) });
  const bodies = await Promise.all(workflows.slice(0, 20).map((w) => git(path, "show", "HEAD:" + w)));
  f.workflows = bodies.flatMap((b, n) => (b.ok ? [readWorkflow(workflows[n].split("/").pop(), b.out)] : []));
  return f;
}
async function githubFacts(repo) {
  const api = (p) => ghJSON("repos/" + repo + p), runs = (sha) => api("/commits/" + sha + "/check-runs?per_page=100");
  const [info, guard, main, pulls] = await Promise.all([api(""), api("/branches/main/protection"), runs("main"),
    api("/pulls?state=all&per_page=5")]);
  if (!info.ok) return { reachable: false };
  const d = info.data ?? {}, rc = guard.data?.required_status_checks;
  // Required checks must also run on PRs; deploy jobs run after merge, so they are never offered.
  const names = (r) => new Set((r.data?.check_runs ?? []).map((c) => c?.name)
    .filter((n) => typeof n === "string" && /^[\w ./()-]{1,80}$/.test(n) && !/deploy|release|publish/i.test(n) && !sensitive.test(n)));
  let onPull = new Set();
  for (const pr of Array.isArray(pulls.data) ? pulls.data : []) {
    const sha = pr?.head?.sha;
    if (typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) && (onPull = names(await runs(sha))).size) break;
  }
  return { reachable: true, push: !!d.permissions?.push, admin: !!d.permissions?.admin, autoMerge: !!d.allow_auto_merge,
    squash: d.allow_squash_merge !== false, defaultBranch: str(d.default_branch),
    protection: guard.ok ? { admins: !!guard.data?.enforce_admins?.enabled, checks: (rc?.contexts?.length ?? 0) + (rc?.checks?.length ?? 0) }
      : /404|Not Found|not protected/i.test(guard.err) ? null : "unknown",
    checks: [...names(main)].filter((n) => onPull.has(n)).slice(0, 10), prChecks: onPull.size > 0 };
}
export async function probe(path) {
  const [g, version, image, ghv, auth, brew] = await Promise.all([gitFacts(path), docker("version", "--format", "{{.Server.Version}}"),
    docker("image", "inspect", testImage), cmd("gh", ["--version"]), ghAuth(), cmd("brew", ["--version"])]);
  const team = routes(path), up = (r) => !!team[r] && !team[r].error;
  const f = { git: g, team: { fullstack: up("fullstack"), review: up("review") }, mac: process.platform === "darwin",
    docker: { installed: !version.missing, running: !!out(version), image: image.ok, custom: !!process.env.AGENT_DESK_TEST_IMAGE },
    gh: { installed: !ghv.missing, auth: auth.ok, brew: brew.ok } };
  const own = async (name) => {
    const label = await docker("image", "inspect", "--format", '{{index .Config.Labels "agentdesk.deps"}}', name);
    f.docker.project = { name, present: label.ok && out(label) === g.depsHash };
  };
  await Promise.all([g.depsHash && f.docker.running && own("agentdesk-test/" + projectId(path) + ":" + g.depsHash),
    g.repo && auth.ok && githubFacts(g.repo).then((r) => (f.github = r))]);
  return f;
}

// Step titles and details also go to the TL in advise(): keep them word for word.
const step = (id, title, ok, detail, action, does) =>
  ({ id, title, state: ok ? "ok" : action ? "todo" : "manual", detail, ...(!ok && action && { action, does }) });
export function plan(level, f) {
  const g = f.git, d = f.docker, h = f.gh, gf = f.github ?? {}, crew = f.team.fullstack && f.team.review;
  const steps = [step("git", "项目是 Git 仓库", g.root && g.commit, !g.root ? "项目目录不是 Git 仓库根目录。请在「项目设置」重新选择仓库根目录。"
    : !g.commit ? "仓库还没有任何提交。AgentDesk 只读取已提交的内容，请先提交一次。"
    : g.dirty ? `有 ${g.dirty} 个未提交的改动，执行时不会包含它们。` : "已提交，工作区干净。")];
  if (level >= 2) steps.push({ ...step("team", "全栈与独立审查成员", crew,
    crew ? "已配置。" : "请在「Agent 团队」点击「全栈」和「独立审查与测试」，选择提供商和模型后保存。"), link: "team" });
  if (level >= 3) {
    const scripts = Object.keys(g.scripts ?? {}), n = "项目有 " + g.dependencies + " 个依赖", lock = g.lockfile, own = d.project;
    steps.push(!d.installed
      ? step("docker", "安装 Docker", 0, "测试在 Docker 容器中运行，本机还没有安装 Docker。", "openDocker", "打开 Docker Desktop 下载页，装好后重新检查。")
      : !d.running ? step("docker", "启动 Docker", 0, "Docker 已安装但没有运行。", "startDocker", "打开 Docker Desktop，启动约需半分钟。")
      : step("docker", "准备测试镜像", d.image, d.image ? "测试镜像已就绪：" + testImage : "缺少测试镜像 " + testImage + "。",
        "pullImage", "下载镜像 " + testImage + "（约 80 MB）。"),
    step("script", "测试脚本", scripts.length, scripts.length ? "可用脚本：" + scripts.slice(0, 8).join("、")
      : "package.json 里没有可运行的脚本。请让维护者添加一个测试脚本（例如 test）。"));
    if (g.dependencies) {
      const [ok, detail, action] = d.custom ? [1, "使用本机指定的测试镜像 " + testImage + "。"]
        : g.workspaces ? [0, "这是一个包含多个子包的 monorepo，依赖镜像暂时无法自动构建。需要维护者准备测试镜像（见 README）。"]
        : !lock ? [0, n + "，但仓库里没有 package-lock.json，无法确定依赖版本。请让维护者提交 package-lock.json 后重新检查。"]
        : !own ? [0, n + "，需要先完成上面的 Docker 步骤，才能构建依赖镜像。"]
        : own.present ? [1, "依赖镜像已就绪，与当前 " + lock + " 一致。"]
        : [0, n + "，测试容器不能联网下载它们，需要一个预装依赖的镜像。", "buildImage"];
      steps.push(step("deps", "准备依赖镜像", ok, detail, action,
        "用已提交的 package.json 和 " + lock + " 构建本项目的测试镜像（npm ci，不运行安装脚本），需联网，约 1–5 分钟。依赖变化后需重建。"));
    }
  }
  if (level >= 4) steps.push(!h.installed ? step("gh", "安装 GitHub CLI", 0, "推送分支和创建 PR 需要 GitHub CLI（gh）。",
    ...(h.brew ? ["installGh", "用 Homebrew 安装 gh（brew install gh）。"] : ["openGh", "打开 GitHub CLI 下载页，装好后重新检查。"]))
    : step("gh", "登录 GitHub", h.auth, h.auth ? "GitHub CLI 已登录。" : "GitHub CLI 还没有登录。",
      f.mac && "ghLogin", "在「终端」运行 gh auth login 和 gh auth setup-git，在浏览器授权后重新检查。"),
  step("repo", "GitHub 仓库与推送权限", g.repo && gf.reachable && gf.push, !g.repo ? "本地仓库的 origin 不是 GitHub 地址。请先把仓库推送到 GitHub。"
    : !h.auth ? "登录 GitHub 后检查 " + g.repo + "。" : !gf.reachable ? "无法访问 " + g.repo + "，请确认当前账号有权限。"
    : gf.push ? g.repo + " · 可以推送。" : "当前 GitHub 账号对 " + g.repo + " 没有推送权限。"));
  if (level >= 5) {
    const reach = gf.reachable, merged = gf.autoMerge && gf.squash, p = gf.protection, checks = gf.checks?.join("、"), deploy = deploys(g);
    const offline = "需要先连上 GitHub 仓库。", none = "main 还没有分支保护。";
    const [detail, action, does] = !reach ? [offline] : p === "unknown" ? ["无法读取 main 分支保护，请确认账号是管理员。"]
      : p?.admins && p.checks ? ["已有分支保护，必需检查对管理员生效。"] : !gf.admin ? ["需要仓库管理员为 main 配置分支保护。"]
      : p && !p.checks ? ["main 已有保护规则，但没有必需检查。请在 Settings → Branches 添加必需检查。"]
      : p ? ["main 的保护规则对管理员不生效。", "enforceAdmins", "在现有 main 保护规则上勾选「对管理员生效」，其他规则不变。"]
      : checks ? [none + "将要求这些检查通过：" + checks, "protectMain", "为 main 新建分支保护：必须通过 " + checks + "，对管理员同样生效，不要求人工审批。"]
      : [gf.prChecks ? "main 还没有分支保护，也没有找到同时在 main 和 PR 上运行的检查。需要维护者添加一个在 PR 上运行的 CI 检查。"
        : none + "需要先有一个在 PR 上运行过的 CI 检查（例如先创建一个 PR 跑一次测试），才能把它设为必需检查。"];
    steps.push(step("automerge", "开启自动合并", reach && merged, !reach ? offline : merged ? "已开启。"
      : gf.admin ? "仓库还没有开启 Allow auto-merge。" : "需要仓库管理员在 Settings → General 开启 Allow auto-merge。",
      reach && gf.admin && "enableAutoMerge", "在 GitHub 上为 " + g.repo + " 开启自动合并和 squash 合并。"),
    step("protection", "main 分支保护", reach && p?.admins && p.checks, detail, action, does),
    step("workflow", "预发布工作流", deploy.length, deploy.length ? "找到：" + deploy.map((w) => w.file).join("、")
      : "没有找到由 push 到 main 触发、且包含 deploy 任务的工作流。部署方式因项目而异，需要维护者在 .github/workflows/ 中添加。"));
  }
  return steps;
}

const SETUP = "AGENTDESK_SETUP As this project's TL, help a non-programmer owner configure automation. " +
  'The materials are local check results. Output one JSON object only, values in Chinese: {"summary":"two or three sentences on the ' +
  'state and next step","explain":{"step id":"plain explanation of why it is needed and what allowing it does, ≤80 characters"},' +
  '"values":{"paths":["directories or files that may change"],"files":["files sent to the model"],"test":"test script",' +
  '"workflow":"workflow file","verifyUrl":"staging check URL"},"reasons":{"paths":"why","files":"why","test":"why","workflow":"why"}}. ' +
  "explain covers every step whose state is not ok, plus one entry keyed values. paths: source directories most relevant to the goal " +
  "(relative, no trailing /, never the repository root). files: verbatim from 文件, inside paths, most relevant first, " +
  `≤${budget} bytes in total, ≤12. Below level 3 leave test empty, else pick the most test-like script. Below level 5 leave ` +
  "workflow and verifyUrl empty, else pick a workflow with deploy true and use its url, or leave it empty. " +
  "Never invent files, scripts or URLs, never claim you ran anything.";
const short = (v, n) => (str(v).trim() && !sensitive.test(v) && !/[\p{Cc}\p{Cf}]/u.test(v.replace(/\n/g, "")) ? v.trim().slice(0, n) : "");
const list = (v) => (Array.isArray(v) ? v.slice(0, 25) : []);
const pick = (o, ok) => Object.fromEntries(Object.entries(o ?? {}).map(([k, s]) => [k, short(s, 240)]).filter(([k, s]) => s && ok(k)));
export function vet(level, facts, raw) {
  const g = facts.git, sizes = new Map((g.files ?? []).map((f) => [f.path, f.size])), tracked = [...sizes.keys()];
  const r = raw?.values ?? {}, issues = [];
  const v = { paths: [], files: [], test: "", repo: "", base: "main", workflow: "", verifyUrl: "", image: "" };
  for (const p of list(r.paths).map((p) => str(p).trim().replace(/\/+$/, "")))
    if (safePath(p) && !v.paths.includes(p) && tracked.some((f) => within(f, [p]))) v.paths.push(p);
  let total = 0;
  for (const f of list(r.files)) {
    const size = sizes.get(f);
    if (size !== undefined && v.files.length < 12 && !v.files.includes(f) && total + size <= budget && within(f, v.paths)) {
      v.files.push(f);
      total += size;
    }
  }
  if (!v.paths.length || !v.files.length) issues.push("没有可用的目录和文件，请补充希望团队处理的范围后重试。");
  if (level >= 3) {
    if (typeof r.test === "string" && Object.hasOwn(g.scripts ?? {}, r.test)) v.test = r.test;
    else issues.push("没有可用的测试脚本。");
    const own = facts.docker.project, image = g.dependencies && !facts.docker.custom;
    if (image && own?.present) v.image = own.name;
    else if (image) issues.push("依赖镜像尚未构建，测试可能因缺少依赖而失败。");
  }
  if (level >= 4) {
    const branch = facts.github?.defaultBranch || g.branch || "main";
    v.repo = g.repo ?? "";
    v.base = level >= 5 || production.test(branch) ? "main" : branch;
    if (!v.repo) issues.push("没有识别到 GitHub 仓库。");
  }
  if (level >= 5) {
    const deploy = deploys(g), chosen = deploy.find((w) => w.file === r.workflow) ?? (deploy.length === 1 ? deploy[0] : undefined);
    const url = URL.parse(str(r.verifyUrl).trim());
    const candidate = url && deploy.some((w) => w.url && URL.parse(w.url)?.href === url.href) ? url.href : chosen?.url;
    if (chosen) v.workflow = chosen.file;
    else issues.push("没有可用的预发布工作流。");
    if (validUrl(candidate)) v.verifyUrl = candidate;
  }
  return { summary: short(raw?.summary, 400), explain: pick(raw?.explain, (k) => /^[a-z]{2,20}$/.test(k)),
    reasons: pick(raw?.reasons, (k) => ["paths", "files", "test", "workflow"].includes(k)), values: v, issues };
}
export function validUrl(href) {
  const u = URL.parse(href ?? "");
  return !!bare(u) && u.hostname.includes(".") && !unsafe(u.href);
}
export async function advise(project, level, goal, ask = delegate) {
  const route = routes(project.path).tl;
  if (!route || route.error) throw new Error("请先在「Agent 团队」配置技术负责人的派工模型");
  const facts = await probe(project.path), steps = plan(level, facts), g = facts.git;
  const materials = { 目标等级: "L" + level, 目标: goal || "未填写", 文件: listing((g.files ?? []).map((f) => ({ path: f.path, bytes: f.size }))),
    脚本: Object.entries(g.scripts ?? {}).map(([k, v]) => k + "：" + v).join("\n"), 依赖数: String(g.dependencies ?? 0),
    工作流: (g.workflows ?? []).map((w) => JSON.stringify(w)).join("\n"), 仓库: g.repo ?? "",
    步骤: steps.map((s) => s.id + " [" + s.state + "] " + s.title + "：" + s.detail).join("\n") };
  const output = await ask(project.path, { role: "tl", title: "辅助配置", task: SETUP, context: materials, light: true,
    expectedProvider: route.provider, expectedAccount: route.account ?? "default" }, undefined, { id: randomUUID(), record() {} });
  if (output.error || typeof output.answer !== "string") throw new Error(problem({ code: output.error }, "TL 没有给出方案，请检查模型服务后重试"));
  const raw = parseJSON(output.answer.replace(/^AGENTDESK_SETUP\s*/i, ""));
  if (!raw) throw new Error("TL 的回复格式不完整，请重试");
  return { steps, ...vet(level, facts, raw) };
}

const need = async (p, message) => { if (!(await p).ok) throw new Error(message); };
const admin = "GitHub 拒绝了修改，请确认账号是仓库管理员", guard = (f) => "repos/" + f.git.repo + "/branches/main/protection";
const actions = {
  openDocker: () => open("https://www.docker.com/products/docker-desktop/"),
  openGh: () => open("https://cli.github.com/"),
  startDocker: () => need(open("-a", "Docker"), "无法启动 Docker Desktop，请手动打开"),
  pullImage: () => need(cmd("docker", ["pull", testImage], { timeout: 280000 }), "镜像下载失败，请检查网络和 Docker 后重试"),
  installGh: () => need(cmd("brew", ["install", "gh"], { timeout: 280000 }), "Homebrew 安装 gh 失败，请改用下载页安装"),
  enableAutoMerge: (f) => need(gh("repos/" + f.git.repo, "PATCH", { allow_auto_merge: true, allow_squash_merge: true }), admin),
  enforceAdmins: (f) => need(gh(guard(f) + "/enforce_admins", "POST"), admin),
  protectMain: (f) => need(gh(guard(f), "PUT", { required_status_checks: { strict: false, contexts: f.github.checks }, enforce_admins: true,
    required_pull_request_reviews: null, restrictions: null }), admin),
  async buildImage({ docker: { project: own }, git: g }) {
    if (!own || own.present || !lockfiles.includes(g.lockfile)) throw new Error("请重新检查后再构建");
    const dir = await mkdtemp(join(tmpdir(), "AgentDesk-image-")), lock = g.lockfile;
    try {
      const file = ["FROM " + projectBase, "WORKDIR /opt/deps", "COPY package.json " + lock + " ./", "RUN npm ci --ignore-scripts --no-audit --no-fund", ""].join("\n");
      for (const [name, body] of [["package.json", g.deps[0]], [lock, g.deps[1]], ["Dockerfile", file]]) await writeFile(join(dir, name), body);
      await need(cmd("docker", ["build", "-q", "-t", own.name, "--label", "agentdesk.deps=" + g.depsHash, dir], { timeout: 600000 }),
        "依赖安装失败，可能需要原生编译或安装脚本，请维护者准备测试镜像（见 README）。");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  async ghLogin() {
    const dir = await mkdtemp(join(tmpdir(), "AgentDesk-")), file = join(dir, "github.command");
    const q = (v) => "'" + v.replaceAll("'", "'\\''") + "'";
    await writeFile(file, ["#!/bin/sh", "/bin/rm -f " + q(file), "/bin/rmdir " + q(dir), "export PATH=" + q(toolPath),
      'echo "AgentDesk · 登录 GitHub"', "gh auth login --hostname github.com --git-protocol https --web && gh auth setup-git && gh auth status",
      'echo ""; echo "完成后回到 AgentDesk 点击「重新检查」。"', ""].join("\n"), { mode: 0o700, flag: "wx" });
    if ((await open("-a", "Terminal", file)).ok) return;
    await rm(dir, { recursive: true, force: true });
    throw new Error("无法打开终端，请检查 Terminal 是否可用");
  },
};
export async function runStep(project, level, id) {
  const facts = await probe(project.path), steps = plan(level, facts), target = steps.find((s) => s.id === id);
  if (!target) throw new Error("找不到这一步，请重新检查");
  if (target.state === "ok") return { steps, message: "这一步已经完成" };
  if (!Object.hasOwn(actions, target.action)) throw new Error("这一步需要手动完成");
  await actions[target.action](facts);
  return { ...(await check(project, level)), message: "已执行：" + target.title };
}
export const check = async (project, level) => ({ steps: plan(level, await probe(project.path)) });

export function displayRemote(url) {
  const u = URL.parse((url = url.trim())), ssh = /^(?:ssh:\/\/)?[\w.-]+@([\w.-]+)[:/](.+?)(?:\.git)?$/.exec(url);
  return /^https?:$/.test(u?.protocol) ? u.host + u.pathname.replace(/\.git$/, "") : ssh ? ssh[1] + "/" + ssh[2] : "";
}
export async function inspectFolder(path) {
  if (!absolute(path)) throw new Error("请提供本机绝对路径");
  const real = await realDir(path);
  if (!real) return { exists: false };
  const [top, branch, origin, head] = await gits(real, "rev-parse --show-toplevel", "symbolic-ref --short HEAD", "remote get-url origin",
    "log -1 --format=%cs");
  const info = { exists: true, path: real, git: top.ok, root: out(top) === real };
  if (!top.ok) return info;
  return { ...info, ...(!info.root && { top: out(top) }), branch: out(branch), remote: displayRemote(out(origin)), updated: out(head) };
}
// https and git@ remotes only. "git@host" would look like an e-mail address to the redaction filter.
export function cloneSource(url) {
  if (typeof url !== "string" || url.length > 300 || sensitive.test((url = url.trim()).replace(/^git@/, ""))) return null;
  const u = URL.parse(url), m = u?.protocol === "https:" ? bare(u) && !u.port && [, u.hostname, u.pathname.replace(/^\/+/, "")]
    : /^git@([\w.-]+):([\w./-]+)$/.exec(url);
  if (!m) return null;
  const host = m[1], parts = m[2].replace(/\/+$/, "").replace(/\.git$/, "").split("/");
  const ok = /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) && parts.length > 1 && parts.length < 5;
  return ok && parts.every((p) => /^\w[\w.-]*$/.test(p) && !p.endsWith(".")) ? { url, host: host.toLowerCase(), name: parts.at(-1) } : null;
}
export async function listRepos() {
  const auth = await ghAuth();
  if (!auth.ok) return auth.missing ? { gh: false, repos: [] } : { gh: true, auth: false, repos: [] };
  const { data } = await ghJSON("user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100");
  const repos = (Array.isArray(data) ? data : []).filter((d) => /^[\w-]+\/[\w.-]+$/.test(str(d?.full_name)));
  return { gh: true, auth: true, repos: repos.map((d) => ({ name: d.full_name, url: "https://github.com/" + d.full_name + ".git",
    private: !!d.private, description: sensitive.test(str(d.description)) ? "" : str(d.description).slice(0, 160) })) };
}
export const defaultParent = (projects) => (projects.at(-1)?.path ? join(projects.at(-1).path, "..") : join(homedir(), "Documents"));
export async function cloneRepo({ url, parent, folder }) {
  const source = cloneSource(url), name = folder ? String(folder).trim() : source?.name;
  if (!source) throw new Error("请填写 https 或 git@ 开头的仓库地址，不要包含账号或令牌");
  if (!absolute(parent)) throw new Error("请选择保存位置");
  if (!/^\w[\w .-]{0,79}$/.test(name) || name.endsWith(".")) throw new Error("文件夹名只能包含字母、数字、空格、点、横线和下划线");
  const base = await realDir(parent), target = join(base, name);
  if (!base) throw new Error("保存位置不存在或无法访问");
  if (await stat(target).catch(() => 0)) throw new Error("保存位置已有同名文件夹「" + name + "」，请换一个名称");
  await mkdir(target);
  const helper = source.host === "github.com" ? ["-c", "credential.helper=!gh auth git-credential"] : [];
  const r = await cmd("git", ["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=never", "-c", "credential.helper=", ...helper,
    "clone", "--no-recurse-submodules", "--", source.url, target], { cwd: base, timeout: 600000 });
  if (r.ok) return target;
  if ((await readdir(target).catch(() => null)) !== null) await rm(target, { recursive: true, force: true });
  throw new Error(/Authentication|could not read Username|Permission denied|Repository not found|403|404/i.test(r.err)
    ? "无法访问该仓库：私有仓库请先登录 GitHub（gh auth login）并确认账号有权限" : "克隆失败，请检查地址和网络后重试");
}
