import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { check, digest } from "./util.mjs";
import { installedManifest, sourceManifest } from "./build-source.mjs";
import { git, kind } from "./workspace.mjs";

// Materialize only the exact inputs of this AgentDesk build, in a fresh private clone.
// No user repo writes. This mode can never ship a remote branch.
export async function installBaseline(project, cwd, expected, signal) {
  const signed = installedManifest(project);
  check(signed && expected === signed.hash && sourceManifest(project).hash === expected,
    "本地源码与已安装版本不一致，请先重新构建并部署");
  const paths = Object.keys(signed.files);
  for (const path of paths) {
    signal.throwIfAborted();
    check(await kind(project, path) === "file" && ["file","missing"].includes(await kind(cwd, path)), "基线包含不安全路径");
    const data = await readFile(join(project, path));
    check(digest(data) === signed.files[path], "准备期间源码改变");
    const target = join(cwd, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data, { mode: (await stat(join(project, path))).mode & 0o755 });
  }
  check(sourceManifest(cwd).hash === expected, "副本含有与构建不一致的源文件");
  await git(cwd, signal, "add", "--", ...paths);
  await git(cwd, signal, "-c", "user.name=AgentDesk", "-c", "user.email=agentdesk@localhost", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "Local build " + expected.slice(0,12));
  await git(cwd, signal, "remote", "remove", "origin");
}
export function assertBuild(project, cwd) {
  const installed = installedManifest(project);
  if (!installed) return;
  let actual;
  try { actual = sourceManifest(cwd).hash; } catch {}
  check(actual === installed.hash, "开发基线与当前 AgentDesk 构建不同。可使用本机已安装版本继续，仅在隔离副本内交付。");
  return actual;
}
