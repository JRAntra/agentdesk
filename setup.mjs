// 辅助配置：本机检查、固定的可授权操作，以及 TL 给出的说明和推荐值。
// 模型只提供说明和候选值，从不执行命令。每个操作由用户逐项允许，
// 执行前重新检查，参数全部来自本机检查结果，不接受页面或模型提供的命令。
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { delegate } from "./dispatch.mjs";
import { sensitive, projectId as identify } from "./events.mjs";
import { toolPath } from "./executor.mjs";
import { safePath } from "./policy.mjs";
import { routesFor } from "./routes.mjs";

const baseImage = "node:22-bookworm-slim";
export const testImage = process.env.AGENT_DESK_TEST_IMAGE || baseImage;
const lockfiles = ["package-lock.json", "npm-shrinkwrap.json"];
const repoPattern = /^[\w-]+\/[\w-][\w.-]*$/;
const production = /prod|(?:^|[./_-])prd(?:[./_-]|$)/i;
const contextBudget = 60000;
const links = {
  docker: "https://www.docker.com/products/docker-desktop/",
  gh: "https://cli.github.com/",
};

function env() {
  return {
    HOME: process.env.HOME || homedir(),
    PATH: toolPath,
    LANG: "en_US.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    NO_COLOR: "1",
    GIT_ALLOW_PROTOCOL: "https:ssh",
    // Never wait for a password or host-key prompt nobody can see.
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new",
    ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
  };
}

// Never throws. Output is only parsed locally, never shown or sent as is.
export function cmd(bin, args, { cwd, timeout = 20000, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      args,
      { cwd, env: env(), timeout, maxBuffer: 4_000_000 },
      (error, stdout, stderr) =>
        resolve({
          ok: !error,
          missing: error?.code === "ENOENT",
          out: String(stdout ?? ""),
          err: String(stderr ?? ""),
        })
    );
    if (input !== undefined) child.stdin?.end(input);
  });
}

const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function githubRepo(url) {
  const m =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w-][\w.-]*?)(?:\.git)?\/?$/.exec(
      url.trim()
    );
  return m && repoPattern.test(m[1]) ? m[1] : "";
}

// Reads a workflow for the facts L5 needs. A simple text check, not a YAML parser.
export function readWorkflow(file, text) {
  const jobs = text.split(/^jobs:\s*$/m)[1] ?? "";
  const url = /^\s+url:\s*['"]?(https:\/\/[^\s'"#]+)/m.exec(text)?.[1] ?? "";
  return {
    file,
    deploy: /^ {2}deploy:\s*$/m.test(jobs),
    push: /^on:[\s\S]*?\bpush\b/m.test(text) || /^on:\s*\[?[^\n]*\bpush\b/m.test(text),
    main: /\bmain\b/.test(text.split(/^jobs:\s*$/m)[0] ?? ""),
    url: production.test(url) || /localhost/i.test(url) ? "" : url,
  };
}

async function gitFacts(path) {
  const git = (...args) =>
    cmd("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: path });
  const root = await git("rev-parse", "--show-toplevel");
  const facts = { root: root.ok && root.out.trim() === path };
  if (!facts.root) return facts;
  const [head, status, branch, origin, tree] = await Promise.all([
    git("rev-parse", "--verify", "HEAD"),
    git("status", "--porcelain"),
    git("symbolic-ref", "--short", "HEAD"),
    git("remote", "get-url", "origin"),
    git("ls-tree", "-r", "-l", "HEAD"),
  ]);
  facts.commit = head.ok;
  facts.dirty = status.ok ? status.out.split("\n").filter(Boolean).length : 0;
  facts.branch = branch.ok ? branch.out.trim() : "";
  facts.repo = origin.ok ? githubRepo(origin.out) : "";
  facts.origin = origin.ok;
  facts.files = [];
  facts.workflows = [];
  const workflows = [];
  for (const line of tree.ok ? tree.out.split("\n") : []) {
    const m = /^(\d{6}) blob [0-9a-f]+\s+(\d+)\t(.+)$/.exec(line);
    if (!m || !["100644", "100755"].includes(m[1])) continue;
    const [, , size, file] = m;
    if (/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(file)) workflows.push(file);
    else if (safePath(file) && facts.files.length < 2000)
      facts.files.push({ path: file, size: Number(size) });
  }
  const manifest = await git("show", "HEAD:package.json");
  const pkg = manifest.ok ? json(manifest.out) : undefined;
  facts.scripts = {};
  for (const [name, body] of Object.entries(pkg?.scripts ?? {}))
    if (/^[a-zA-Z0-9_][\w.:-]{0,70}$/.test(name) && typeof body === "string")
      facts.scripts[name] = sensitive.test(body) ? "" : body.slice(0, 160);
  facts.dependencies = Object.keys({
    ...pkg?.dependencies,
    ...pkg?.devDependencies,
  }).length;
  facts.workspaces = !!pkg?.workspaces;
  facts.lockfile = "";
  for (const name of lockfiles) {
    const lock = await git("show", "HEAD:" + name);
    if (!lock.ok) continue;
    facts.lockfile = name;
    // Names the test image after the committed dependency files, so a change shows up as stale.
    facts.depsHash = createHash("sha256")
      .update(manifest.out + "\0" + name + "\0" + lock.out)
      .digest("hex")
      .slice(0, 12);
    break;
  }
  for (const file of workflows.slice(0, 20)) {
    const body = await git("show", "HEAD:" + file);
    if (body.ok) facts.workflows.push(readWorkflow(file.split("/").pop(), body.out));
  }
  return facts;
}

async function githubFacts(repo) {
  const api = async (path) => {
    const r = await cmd("gh", ["api", "--hostname", "github.com", path]);
    return { ...r, data: r.ok ? json(r.out) : undefined };
  };
  const [info, protection, runs] = await Promise.all([
    api("repos/" + repo),
    api("repos/" + repo + "/branches/main/protection"),
    api("repos/" + repo + "/commits/main/check-runs?per_page=100"),
  ]);
  const facts = { reachable: info.ok };
  if (!info.ok) return facts;
  const d = info.data ?? {};
  facts.push = !!d.permissions?.push;
  facts.admin = !!d.permissions?.admin;
  facts.autoMerge = !!d.allow_auto_merge;
  facts.squash = d.allow_squash_merge !== false;
  facts.defaultBranch = typeof d.default_branch === "string" ? d.default_branch : "";
  if (protection.ok) {
    const checks = protection.data?.required_status_checks;
    facts.protection = {
      admins: !!protection.data?.enforce_admins?.enabled,
      checks: (checks?.contexts?.length ?? 0) + (checks?.checks?.length ?? 0),
    };
  } else facts.protection = /404|Not Found|not protected/i.test(protection.err) ? null : "unknown";
  // Required checks must also run on pull requests, or every PR would wait forever.
  // A deploy job runs after merge, so it is never offered.
  const names = (data) =>
    (data?.check_runs ?? [])
      .map((r) => r?.name)
      .filter(
        (n) =>
          typeof n === "string" &&
          /^[\w ./()-]{1,80}$/.test(n) &&
          !/deploy|release|publish/i.test(n) &&
          !sensitive.test(n)
      );
  const onMain = new Set(names(runs.data));
  const pulls = await api("repos/" + repo + "/pulls?state=all&per_page=5");
  let onPull = new Set();
  for (const pr of Array.isArray(pulls.data) ? pulls.data : []) {
    const sha = pr?.head?.sha;
    if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) continue;
    onPull = new Set(names((await api("repos/" + repo + "/commits/" + sha + "/check-runs?per_page=100")).data));
    if (onPull.size) break;
  }
  facts.checks = [...onMain].filter((n) => onPull.has(n)).slice(0, 10);
  facts.prChecks = onPull.size > 0;
  return facts;
}

export async function probe(path) {
  const [git, docker, image, gh, auth, brew] = await Promise.all([
    gitFacts(path),
    cmd("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 15000 }),
    cmd("docker", ["image", "inspect", testImage], { timeout: 15000 }),
    cmd("gh", ["--version"]),
    cmd("gh", ["auth", "status", "--hostname", "github.com"]),
    cmd("brew", ["--version"]),
  ]);
  let team = {};
  try {
    team = routesFor(path);
  } catch {}
  const facts = {
    git,
    team: {
      fullstack: !!team.fullstack && !team.fullstack.error,
      review: !!team.review && !team.review.error,
      tl: !!team.tl && !team.tl.error,
    },
    docker: {
      installed: !docker.missing,
      running: docker.ok && !!docker.out.trim(),
      image: image.ok,
      custom: !!process.env.AGENT_DESK_TEST_IMAGE,
    },
    gh: { installed: !gh.missing, auth: auth.ok, brew: brew.ok },
    mac: process.platform === "darwin",
  };
  if (git.depsHash && facts.docker.running) {
    const name = "agentdesk-test/" + identify(path) + ":" + git.depsHash;
    const found = await cmd("docker", ["image", "inspect", name], { timeout: 15000 });
    facts.docker.project = { name, present: found.ok };
  }
  if (git.repo && facts.gh.auth) facts.github = await githubFacts(git.repo);
  return facts;
}

const step = (id, title, ok, detail, extra = {}) => ({
  id,
  title,
  state: ok ? "ok" : extra.action ? "todo" : "manual",
  detail,
  ...extra,
});

// Ordered steps for a level. Each "todo" step has exactly one fixed action.
export function plan(level, f) {
  const steps = [];
  const g = f.git;
  steps.push(
    step(
      "git",
      "项目是 Git 仓库",
      g.root && g.commit,
      !g.root
        ? "项目目录不是 Git 仓库根目录。请在「项目设置」重新选择仓库根目录。"
        : !g.commit
          ? "仓库还没有任何提交。AgentDesk 只读取已提交的内容，请先提交一次。"
          : g.dirty
            ? `有 ${g.dirty} 个未提交的改动，执行时不会包含它们。`
            : "已提交，工作区干净。"
    )
  );
  if (level >= 2)
    steps.push(
      step(
        "team",
        "全栈与独立审查成员",
        f.team.fullstack && f.team.review,
        f.team.fullstack && f.team.review
          ? "已配置。"
          : "请在「Agent 团队」点击「全栈」和「独立审查与测试」，选择提供商和模型后保存。",
        { link: "team" }
      )
    );
  if (level >= 3) {
    const d = f.docker;
    if (!d.installed)
      steps.push(
        step("docker", "安装 Docker", false, "测试在 Docker 容器中运行，本机还没有安装 Docker。", {
          action: "openDocker",
          does: "打开 Docker Desktop 下载页。安装完成后回来重新检查。",
        })
      );
    else if (!d.running)
      steps.push(
        step("docker", "启动 Docker", false, "Docker 已安装但没有运行。", {
          action: "startDocker",
          does: "在本机打开 Docker Desktop。启动需要约半分钟。",
        })
      );
    else
      steps.push(
        step("docker", "准备测试镜像", d.image, d.image ? "测试镜像已就绪：" + testImage : "缺少测试镜像 " + testImage + "。", {
          ...(d.image
            ? {}
            : { action: "pullImage", does: "下载镜像 " + testImage + "（约 80 MB）。" }),
        })
      );
    const names = Object.keys(g.scripts ?? {});
    steps.push(
      step(
        "script",
        "测试脚本",
        names.length > 0,
        names.length
          ? "可用脚本：" + names.slice(0, 8).join("、")
          : "package.json 里没有可运行的脚本。请让维护者添加一个测试脚本（例如 test）。"
      )
    );
    if (g.dependencies) {
      const own = d.project;
      let ok = false,
        detail,
        build = {};
      if (d.custom) {
        ok = true;
        detail = "使用本机指定的测试镜像 " + testImage + "。";
      } else if (g.workspaces)
        detail =
          "这是一个包含多个子包的 monorepo，依赖镜像暂时无法自动构建。需要维护者准备测试镜像（见 README 第 4 节）。";
      else if (!g.lockfile)
        detail =
          "项目有 " + g.dependencies + " 个依赖，但仓库里没有 package-lock.json，无法确定依赖版本。请让维护者提交 package-lock.json 后重新检查。";
      else if (!own)
        detail = "项目有 " + g.dependencies + " 个依赖，需要先完成上面的 Docker 步骤，才能构建依赖镜像。";
      else if (own.present) {
        ok = true;
        detail = "依赖镜像已就绪，与当前 " + g.lockfile + " 一致。";
      } else {
        detail =
          "项目有 " + g.dependencies + " 个依赖，测试容器不能联网下载它们，需要一个预装依赖的镜像。";
        build = {
          action: "buildImage",
          does:
            "根据仓库中已提交的 package.json 和 " +
            g.lockfile +
            " 构建本项目专用的测试镜像（npm ci，不运行安装脚本）。会联网下载依赖，通常需要 1 到 5 分钟。依赖变化后需要重新构建。",
        };
      }
      steps.push(step("deps", "准备依赖镜像", ok, detail, build));
    }
  }
  if (level >= 4) {
    const gh = f.gh;
    if (!gh.installed)
      steps.push(
        step("gh", "安装 GitHub CLI", false, "推送分支和创建 PR 需要 GitHub CLI（gh）。", {
          action: gh.brew ? "installGh" : "openGh",
          does: gh.brew
            ? "用 Homebrew 安装 gh（brew install gh）。"
            : "打开 GitHub CLI 下载页。安装完成后回来重新检查。",
        })
      );
    else
      steps.push(
        step("gh", "登录 GitHub", gh.auth, gh.auth ? "GitHub CLI 已登录。" : "GitHub CLI 还没有登录。", {
          ...(gh.auth || !f.mac
            ? {}
            : {
                action: "ghLogin",
                does: "打开「终端」运行 gh auth login 和 gh auth setup-git。按提示在浏览器完成授权后回来重新检查。",
              }),
        })
      );
    const gf = f.github;
    steps.push(
      step(
        "repo",
        "GitHub 仓库与推送权限",
        !!g.repo && gf?.reachable && gf.push,
        !g.repo
          ? "本地仓库的 origin 不是 GitHub 地址。请先把仓库推送到 GitHub。"
          : !gh.auth
            ? "登录 GitHub 后检查 " + g.repo + "。"
            : !gf?.reachable
              ? "无法访问 " + g.repo + "，请确认当前账号有权限。"
              : gf.push
                ? g.repo + " · 可以推送。"
                : "当前 GitHub 账号对 " + g.repo + " 没有推送权限。"
      )
    );
  }
  if (level >= 5) {
    const gf = f.github ?? {};
    const reach = gf.reachable;
    steps.push(
      step(
        "automerge",
        "开启自动合并",
        reach && gf.autoMerge && gf.squash,
        !reach
          ? "需要先连上 GitHub 仓库。"
          : gf.autoMerge && gf.squash
            ? "已开启。"
            : gf.admin
              ? "仓库还没有开启 Allow auto-merge。"
              : "需要仓库管理员在 Settings → General 开启 Allow auto-merge。",
        reach && gf.admin && !(gf.autoMerge && gf.squash)
          ? {
              action: "enableAutoMerge",
              does: "在 GitHub 上为 " + g.repo + " 开启自动合并和 squash 合并。",
            }
          : {}
      )
    );
    const p = gf.protection;
    let protect = {};
    let detail = "需要先连上 GitHub 仓库。";
    if (reach && p === "unknown") detail = "无法读取 main 分支保护，请确认账号是管理员。";
    else if (reach && p && p.admins && p.checks) detail = "已有分支保护，必需检查对管理员生效。";
    else if (reach && !gf.admin) detail = "需要仓库管理员为 main 配置分支保护。";
    else if (reach && p && !p.checks)
      detail = "main 已有保护规则，但没有必需检查。请在 Settings → Branches 添加必需检查。";
    else if (reach && p && !p.admins) {
      detail = "main 的保护规则对管理员不生效。";
      protect = {
        action: "enforceAdmins",
        does: "在现有 main 保护规则上勾选「对管理员生效」，其他规则不变。",
      };
    } else if (reach && !p && !gf.checks?.length)
      detail = gf.prChecks
        ? "main 还没有分支保护，也没有找到同时在 main 和 PR 上运行的检查。需要维护者添加一个在 PR 上运行的 CI 检查。"
        : "main 还没有分支保护。需要先有一个在 PR 上运行过的 CI 检查（例如先创建一个 PR 跑一次测试），才能把它设为必需检查。";
    else if (reach && !p) {
      detail = "main 还没有分支保护。将要求这些检查通过：" + gf.checks.join("、");
      protect = {
        action: "protectMain",
        does:
          "为 main 新建分支保护：必须通过 " +
          gf.checks.join("、") +
          "，对管理员同样生效，不要求人工审批。",
      };
    }
    steps.push(
      step("protection", "main 分支保护", !!(reach && p && p !== "unknown" && p.admins && p.checks), detail, protect)
    );
    const deploy = (g.workflows ?? []).filter((w) => w.deploy && w.push && w.main);
    steps.push(
      step(
        "workflow",
        "预发布工作流",
        deploy.length > 0,
        deploy.length
          ? "找到：" + deploy.map((w) => w.file).join("、")
          : "没有找到由 push 到 main 触发、且包含 deploy 任务的工作流。部署方式因项目而异，需要维护者在 .github/workflows/ 中添加。"
      )
    );
  }
  return steps;
}

// The facts the TL may read: names and sizes only, never file contents.
function brief(level, facts, steps, goal) {
  const g = facts.git;
  return {
    level,
    goal,
    files: (g.files ?? []).slice(0, 600).map((f) => [f.path, f.size]),
    scripts: g.scripts ?? {},
    dependencies: g.dependencies ?? 0,
    workflows: g.workflows ?? [],
    repo: g.repo ?? "",
    steps: steps.map(({ id, title, state, detail }) => ({ id, title, state, detail })),
    budget: contextBudget,
  };
}

const instruction = [
  "AGENTDESK_SETUP 你是本项目的 Tech Leader，正在帮不会写代码的项目负责人配置项目自动化权限。",
  "参考材料是本机检查结果：level 是目标等级，goal 是负责人想让团队处理的范围（可能为空），files 是仓库中已提交的文件路径和字节数，scripts 是 package.json 脚本，workflows 是 GitHub 工作流，steps 是各项检查的状态。",
  "只输出一个 JSON 对象，不要输出其他文字或 Markdown：",
  '{"summary":"两三句话说明当前状态和接下来要做什么","explain":{"步骤id":"用通俗中文解释这一步为什么需要、允许后会发生什么，80字以内"},"values":{"paths":["可修改的目录或文件"],"files":["发送给模型的文件"],"test":"测试脚本名","workflow":"工作流文件名","verifyUrl":"预发布验证地址"},"reasons":{"paths":"选择理由","files":"选择理由","test":"选择理由","workflow":"选择理由"}}',
  "explain 为 steps 中每个状态不是 ok 的步骤写说明，另外为 values 写一条说明（键为 values）。",
  "paths 选择与 goal 最相关的源码目录（相对路径，不以 / 结尾），没有 goal 时选主要源码目录；不要选整个仓库根目录。files 从 files 中挑选 paths 范围内最相关的文件，字节数合计不超过 budget，最多 12 个，必须原样使用 files 里的路径。",
  "level 不足 3 时 test 留空；否则从 scripts 中选最像测试的脚本名。level 不足 5 时 workflow 和 verifyUrl 留空；否则从 workflows 中选 deploy 为 true 的文件名，verifyUrl 使用其中的 url，没有就留空，不要编造地址。",
  "不要编造不存在的文件、脚本或步骤，不要声称已经执行了任何操作。",
].join("\n");

function extract(answer) {
  const text = answer.replace(/^AGENTDESK_SETUP\s*/i, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? json(text.slice(start, end + 1)) : undefined;
}

const short = (v, n) =>
  typeof v === "string" && v.trim() && !sensitive.test(v) && !/[\p{Cc}\p{Cf}]/u.test(v.replace(/\n/g, ""))
    ? v.trim().slice(0, n)
    : "";

// Keeps only values that the local checks can confirm.
export function vet(level, facts, raw) {
  const g = facts.git;
  const sizes = new Map((g.files ?? []).map((f) => [f.path, f.size]));
  const tracked = [...sizes.keys()];
  const values = { paths: [], files: [], test: "", repo: "", base: "main", workflow: "", verifyUrl: "" };
  const issues = [];
  const r = raw?.values ?? {};
  for (const p of Array.isArray(r.paths) ? r.paths.slice(0, 25) : []) {
    const path = typeof p === "string" ? p.trim().replace(/\/+$/, "") : "";
    if (
      safePath(path) &&
      !values.paths.includes(path) &&
      (sizes.has(path) || tracked.some((f) => f.startsWith(path + "/")))
    )
      values.paths.push(path);
  }
  let total = 0;
  for (const f of Array.isArray(r.files) ? r.files.slice(0, 25) : []) {
    const size = sizes.get(f);
    if (
      size !== undefined &&
      values.files.length < 12 &&
      !values.files.includes(f) &&
      total + size <= contextBudget &&
      values.paths.some((d) => f === d || f.startsWith(d + "/"))
    ) {
      values.files.push(f);
      total += size;
    }
  }
  if (!values.paths.length || !values.files.length)
    issues.push("没有得到可用的目录和文件，请补充想让团队处理的范围后重试。");
  values.image = "";
  if (level >= 3) {
    if (typeof r.test === "string" && Object.hasOwn(g.scripts ?? {}, r.test)) values.test = r.test;
    else issues.push("没有可用的测试脚本。");
    if (g.dependencies && !facts.docker.custom) {
      if (facts.docker.project?.present) values.image = facts.docker.project.name;
      else issues.push("依赖镜像还没有构建，保存后测试可能因缺少依赖而失败。");
    }
  }
  if (level >= 4) {
    values.repo = g.repo ?? "";
    const branch = facts.github?.defaultBranch || g.branch || "main";
    values.base = level >= 5 ? "main" : production.test(branch) ? "main" : branch;
    if (!values.repo) issues.push("没有识别到 GitHub 仓库。");
  }
  if (level >= 5) {
    const deploy = (g.workflows ?? []).filter((w) => w.deploy && w.push && w.main);
    const chosen = deploy.find((w) => w.file === r.workflow) ?? (deploy.length === 1 ? deploy[0] : undefined);
    if (chosen) values.workflow = chosen.file;
    else issues.push("没有可用的预发布工作流。");
    const url = URL.parse(typeof r.verifyUrl === "string" ? r.verifyUrl.trim() : "");
    const known = deploy.map((w) => w.url).filter(Boolean);
    const candidate = url?.href && known.some((k) => URL.parse(k)?.href === url.href) ? url.href : chosen?.url ?? "";
    if (validUrl(candidate)) values.verifyUrl = candidate;
  }
  const explain = {};
  for (const [k, v] of Object.entries(raw?.explain ?? {}))
    if (/^[a-z]{2,20}$/.test(k) && short(v, 240)) explain[k] = short(v, 240);
  const reasons = {};
  for (const [k, v] of Object.entries(raw?.reasons ?? {}))
    if (["paths", "files", "test", "workflow"].includes(k) && short(v, 240)) reasons[k] = short(v, 240);
  return { summary: short(raw?.summary, 400), explain, reasons, values, issues };
}

export function validUrl(href) {
  const u = URL.parse(href ?? "");
  return !!(
    u &&
    u.protocol === "https:" &&
    !u.username &&
    !u.password &&
    !u.search &&
    !u.hash &&
    u.hostname.includes(".") &&
    !production.test(u.href) &&
    !/localhost/i.test(u.href)
  );
}

const errors = {
  quota: "模型额度不足或受到限流",
  login_required: "请先登录技术负责人使用的模型服务",
  cli_not_found: "未找到模型客户端",
  timeout: "模型响应超时，请重试",
  busy: "并发调用过多，请稍后重试",
  route_unavailable: "请先在「Agent 团队」配置技术负责人的派工模型",
  redaction_required: "项目信息中含有疑似敏感内容，已停止发送",
};

export async function advise(project, level, goal, ask = delegate) {
  const facts = await probe(project.path);
  const steps = plan(level, facts);
  let route;
  try {
    route = routesFor(project.path).tl;
  } catch {}
  if (!route || route.error) throw new Error(errors.route_unavailable);
  const output = await ask(
    project.path,
    {
      role: "tl",
      title: "辅助配置",
      task: instruction,
      context: JSON.stringify(brief(level, facts, steps, goal)),
      expectedProvider: route.provider,
      expectedAccount: route.provider === "claude" ? (route.account ?? "default") : undefined,
    },
    undefined,
    { id: randomUUID(), record() {} }
  );
  if (output.error || typeof output.answer !== "string")
    throw new Error(errors[output.error] ?? "TL 没有给出方案，请检查模型服务后重试");
  const raw = extract(output.answer);
  if (!raw) throw new Error("TL 的回复格式不完整，请重试");
  return { steps, ...vet(level, facts, raw) };
}

async function terminal(lines) {
  const dir = await mkdtemp(join(tmpdir(), "AgentDesk-"));
  const file = join(dir, "github.command");
  const quote = (v) => "'" + v.replaceAll("'", "'\\''") + "'";
  const script = [
    "#!/bin/sh",
    "/bin/rm -f " + quote(file),
    "/bin/rmdir " + quote(dir),
    "export PATH=" + quote(toolPath),
    ...lines,
    "",
  ].join("\n");
  await writeFile(file, script, { mode: 0o700, flag: "wx" });
  const opened = await cmd("/usr/bin/open", ["-a", "Terminal", file], { timeout: 30000 });
  if (!opened.ok) {
    await rm(dirname(file), { recursive: true, force: true });
    throw new Error("无法打开终端，请检查 Terminal 是否可用");
  }
}

const actions = {
  async openDocker() {
    await cmd("/usr/bin/open", [links.docker]);
  },
  async openGh() {
    await cmd("/usr/bin/open", [links.gh]);
  },
  async startDocker() {
    const r = await cmd("/usr/bin/open", ["-a", "Docker"], { timeout: 30000 });
    if (!r.ok) throw new Error("无法启动 Docker Desktop，请手动打开它");
  },
  async pullImage() {
    const r = await cmd("docker", ["pull", testImage], { timeout: 280000 });
    if (!r.ok) throw new Error("镜像下载失败，请检查网络和 Docker 状态后重试");
  },
  async buildImage(facts, path) {
    const own = facts.docker.project;
    const lock = facts.git.lockfile;
    if (!own || own.present || !lockfiles.includes(lock)) throw new Error("请重新检查后再构建");
    const dir = await mkdtemp(join(tmpdir(), "AgentDesk-image-"));
    try {
      // Only the committed dependency files go into the build. No source, no uncommitted changes.
      for (const name of ["package.json", lock]) {
        const file = await cmd("git", ["show", "HEAD:" + name], { cwd: path });
        if (!file.ok) throw new Error("无法读取已提交的 " + name);
        await writeFile(join(dir, name), file.out);
      }
      await writeFile(
        join(dir, "Dockerfile"),
        [
          "FROM " + baseImage,
          "WORKDIR /opt/deps",
          "COPY package.json " + lock + " ./",
          "RUN npm ci --ignore-scripts --no-audit --no-fund",
          "",
        ].join("\n")
      );
      const r = await cmd(
        "docker",
        ["build", "-q", "-t", own.name, "--label", "agentdesk.deps=" + facts.git.depsHash, dir],
        { timeout: 600000 }
      );
      if (!r.ok)
        throw new Error(
          "依赖安装失败。这类项目可能需要原生编译或安装脚本，需要维护者准备测试镜像（见 README 第 4 节）。"
        );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  async installGh() {
    const r = await cmd("brew", ["install", "gh"], { timeout: 280000 });
    if (!r.ok) throw new Error("Homebrew 安装 gh 失败，请改用下载页安装");
  },
  async ghLogin() {
    await terminal([
      'echo "AgentDesk · 登录 GitHub"',
      'echo "按提示选择 GitHub.com、HTTPS，并在浏览器完成授权。"',
      "gh auth login --hostname github.com --git-protocol https --web && gh auth setup-git && gh auth status",
      'echo ""; echo "完成后回到 AgentDesk 点击「重新检查」。"',
    ]);
  },
  async enableAutoMerge(facts) {
    const r = await cmd("gh", [
      "api", "--hostname", "github.com", "-X", "PATCH", "repos/" + facts.git.repo,
      "-F", "allow_auto_merge=true", "-F", "allow_squash_merge=true",
    ]);
    if (!r.ok) throw new Error("GitHub 拒绝了修改，请确认当前账号是仓库管理员");
  },
  async enforceAdmins(facts) {
    const r = await cmd("gh", [
      "api", "--hostname", "github.com", "-X", "POST",
      "repos/" + facts.git.repo + "/branches/main/protection/enforce_admins",
    ]);
    if (!r.ok) throw new Error("GitHub 拒绝了修改，请确认当前账号是仓库管理员");
  },
  async protectMain(facts) {
    const body = JSON.stringify({
      required_status_checks: { strict: false, contexts: facts.github.checks },
      enforce_admins: true,
      required_pull_request_reviews: null,
      restrictions: null,
    });
    const r = await cmd(
      "gh",
      ["api", "--hostname", "github.com", "-X", "PUT", "repos/" + facts.git.repo + "/branches/main/protection", "--input", "-"],
      { input: body }
    );
    if (!r.ok) throw new Error("GitHub 拒绝了修改，请确认当前账号是仓库管理员");
  },
};

// Runs the action that a fresh check still asks for. The page only names the step.
export async function runStep(project, level, id) {
  const facts = await probe(project.path);
  const target = plan(level, facts).find((s) => s.id === id);
  if (!target) throw new Error("找不到这一步，请重新检查");
  if (target.state === "ok") return { steps: plan(level, facts), message: "这一步已经完成" };
  if (!target.action || !Object.hasOwn(actions, target.action))
    throw new Error("这一步需要手动完成");
  await actions[target.action](facts, project.path);
  const after = await probe(project.path);
  return { steps: plan(level, after), message: "已执行：" + target.title };
}

export async function check(project, level) {
  return { steps: plan(level, await probe(project.path)) };
}
