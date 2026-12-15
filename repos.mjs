// 关联代码库：查看本机文件夹的 Git 状态、列出 GitHub 仓库、克隆远端仓库。
// 克隆只写入一个新建的子目录，不运行仓库钩子，也不拉取子模块。
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { cmd } from "./setup.mjs";
import { sensitive } from "./events.mjs";

const git = (cwd, ...args) =>
  cmd("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd });

// Shows where a remote points without leaking credentials or tokens.
export function displayRemote(url) {
  const u = URL.parse(url.trim());
  if (u && /^https?:$/.test(u.protocol)) return u.host + u.pathname.replace(/\.git$/, "");
  const ssh = /^(?:ssh:\/\/)?[\w.-]+@([\w.-]+)[:/](.+?)(?:\.git)?$/.exec(url.trim());
  return ssh ? ssh[1] + "/" + ssh[2] : "";
}

export async function inspectFolder(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.length > 1024)
    throw new Error("请提供本机绝对路径");
  let real;
  try {
    real = realpathSync(path);
    if (!(await stat(real)).isDirectory()) throw new Error();
  } catch {
    return { exists: false };
  }
  const root = await git(real, "rev-parse", "--show-toplevel");
  const info = { exists: true, path: real, git: root.ok, root: root.ok && root.out.trim() === real };
  if (!root.ok) return info;
  if (!info.root) info.top = root.out.trim();
  const [branch, origin, head] = await Promise.all([
    git(real, "symbolic-ref", "--short", "HEAD"),
    git(real, "remote", "get-url", "origin"),
    git(real, "log", "-1", "--format=%cs"),
  ]);
  info.branch = branch.ok ? branch.out.trim() : "";
  info.remote = origin.ok ? displayRemote(origin.out) : "";
  info.updated = head.ok ? head.out.trim() : "";
  return info;
}

// Accepts https and ssh remotes only. No credentials, no local or helper transports.
export function cloneSource(url) {
  // "git@host" looks like an email address to the redaction filter, so check the rest.
  if (typeof url !== "string" || url.length > 300 || sensitive.test(url.trim().replace(/^git@/, "")))
    return null;
  const text = url.trim();
  const u = URL.parse(text);
  let host, path;
  if (u && u.protocol === "https:") {
    if (u.username || u.password || u.search || u.hash || u.port) return null;
    host = u.hostname;
    path = u.pathname.replace(/^\/+/, "");
  } else {
    const ssh = /^git@([\w.-]+):([\w.\/-]+)$/.exec(text);
    if (!ssh) return null;
    [, host, path] = ssh;
  }
  path = path.replace(/\/+$/, "").replace(/\.git$/, "");
  const parts = path.split("/");
  if (
    !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) ||
    parts.length < 2 ||
    parts.length > 4 ||
    parts.some((p) => !/^[\w][\w.-]*$/.test(p) || p.endsWith("."))
  )
    return null;
  return { url: text, host: host.toLowerCase(), name: parts.at(-1), display: host + "/" + path };
}

export async function listRepos() {
  const auth = await cmd("gh", ["auth", "status", "--hostname", "github.com"]);
  if (auth.missing) return { gh: false, repos: [] };
  if (!auth.ok) return { gh: true, auth: false, repos: [] };
  const r = await cmd("gh", [
    "api", "--hostname", "github.com",
    "user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100",
  ]);
  let data = [];
  try {
    data = r.ok ? JSON.parse(r.out) : [];
  } catch {}
  const repos = (Array.isArray(data) ? data : [])
    .filter((d) => typeof d?.full_name === "string" && /^[\w-]+\/[\w.-]+$/.test(d.full_name))
    .map((d) => ({
      name: d.full_name,
      url: "https://github.com/" + d.full_name + ".git",
      private: !!d.private,
      description:
        typeof d.description === "string" && !sensitive.test(d.description)
          ? d.description.slice(0, 160)
          : "",
      updated: typeof d.pushed_at === "string" ? d.pushed_at : "",
    }));
  return { gh: true, auth: true, repos };
}

export function defaultParent(projects) {
  const last = projects.at(-1)?.path;
  return last ? join(last, "..") : join(homedir(), "Documents");
}

// Clones into parent/name. Returns the new folder. The caller registers it.
export async function cloneRepo({ url, parent, folder }) {
  const source = cloneSource(url);
  if (!source) throw new Error("请填写 https 或 git@ 开头的仓库地址，不要包含账号或令牌");
  if (typeof parent !== "string" || !isAbsolute(parent) || parent.length > 1024)
    throw new Error("请选择保存位置");
  const name = folder ? String(folder).trim() : source.name;
  if (!/^[\w][\w .-]{0,79}$/.test(name) || name.endsWith(".") || basename(name) !== name)
    throw new Error("文件夹名只能包含字母、数字、空格、点、横线和下划线");
  let base;
  try {
    base = realpathSync(parent);
    if (!(await stat(base)).isDirectory()) throw new Error();
  } catch {
    throw new Error("保存位置不存在或无法访问");
  }
  const target = join(base, name);
  try {
    await stat(target);
    throw Object.assign(new Error("保存位置已有同名文件夹「" + name + "」，请换一个名称"), { exists: true });
  } catch (e) {
    if (e.exists) throw e;
  }
  await mkdir(target);
  const github = source.host === "github.com";
  const r = await cmd(
    "git",
    [
      "-c", "core.hooksPath=/dev/null",
      "-c", "protocol.file.allow=never",
      "-c", "credential.helper=",
      ...(github ? ["-c", "credential.helper=!gh auth git-credential"] : []),
      "clone", "--no-recurse-submodules", "--", source.url, target,
    ],
    { cwd: base, timeout: 600000 }
  );
  if (!r.ok) {
    // Only remove what this clone created.
    if ((await readdir(target).catch(() => null)) !== null)
      await rm(target, { recursive: true, force: true });
    throw new Error(
      /Authentication|could not read Username|Permission denied|Repository not found|403|404/i.test(r.err)
        ? "无法访问该仓库。私有仓库请先在「辅助配置」或终端登录 GitHub（gh auth login），并确认账号有权限"
        : "克隆失败，请检查地址和网络后重试"
    );
  }
  return target;
}
