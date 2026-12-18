// The bundle contains hashes only. No working copy, user data, credentials or Git metadata.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const hash = data => createHash("sha256").update(data).digest("hex");
const dirs = ["src", "ui", "mac", "test"];
const top = ["build.mjs", "package.json", "package-lock.json"];
export function sourceManifest(root) {
  const paths = [...top];
  for (const dir of dirs) {
    const d = join(root, dir);
    const stat = lstatSync(d, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory()) throw Error("Invalid source directory");
    for (const file of readdirSync(d)) {
      if (/^[\w-][\w.-]*\.(?:[cm]?js|jsx|css|html|sh|swift)$/.test(file)) paths.push(dir + "/" + file);
    }
  }
  const files = {};
  for (const path of paths.sort()) {
    const file = join(root, path), st = lstatSync(file);
    if (!st.isFile() || st.size > 4000000 || st.nlink !== 1) throw Error("Invalid build source " + path);
    files[path] = hash(readFileSync(file));
  }
  return { files, hash: hash(JSON.stringify(files)) };
}
export function installedManifest(project) {
  const pkg = join(project, "package.json");
  if (!lstatSync(pkg, { throwIfNoEntry: false })?.isFile()) return;
  const { name, repository } = JSON.parse(readFileSync(pkg, "utf8"));
  if (name !== "agentdesk-team" || repository !== "github:JRAntra/agentdesk") return;
  for (const path of ["./build-sources.json", "../dist/build-sources.json"]) {
    const file = fileURLToPath(new URL(path, import.meta.url));
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) return JSON.parse(readFileSync(file, "utf8"));
  }
  throw Error("AgentDesk build manifest is missing");
}
