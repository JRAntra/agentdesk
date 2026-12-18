// Local previews. Settings are supplied by the project owner, never by a model.
// Publish only fixed assets on loopback. No directory walks in response to requests.
import { execFile, fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { copyFile, cp, mkdir, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { check, digest, home, iso, toolPath } from "./util.mjs";
import { readOnly } from "./db.mjs";
import { targets, preferences } from "./contracts.mjs";
import { kind } from "./workspace.mjs";
import { demoBackend, demoClient } from "./demo.mjs";

const exec = promisify(execFile);
export const deliveryKey = s => digest(JSON.stringify([s.target,
  ...(targets[s.target].includes("web") ? [s.build, s.output] : []),
  ...(targets[s.target].includes("mac") ? [s.macScheme] : [])]));
const base = () => join(home(), "previews");
const rootFor = (feature, id) => {
  check(/^[a-f0-9-]{36}$/.test(feature) && /^[a-f0-9]{64}$/.test(id), "无效验收编号");
  return join(base(), feature + "-" + id);
};
const mime = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".css": "text/css", ".svg": "image/svg+xml",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2" };

async function assets(dir, backend = false) {
  const files = new Map();
  let bytes = 0, count = 0;
  async function walk(rel) {
    const entries = await readdir(join(dir, rel), { withFileTypes: true });
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = rel + e.name;
      check(++count <= 10000 && path.length <= 400 && !e.name.startsWith(".") && (e.isFile() || e.isDirectory()), "验收产物包含特殊文件或超过限制");
      if (e.isDirectory()) await walk(path + "/");
      else {
        check((bytes += (await stat(join(dir, path))).size) <= 128 * 1024 * 1024, "预览超过 128 MB 限制");
        const file = await readFile(join(dir, path));
        files.set("/" + path, file);
      }
    }
  }
  await walk("");
  check(backend ? files.get("/desktop.mjs")?.length : files.get("/index.html")?.length, "构建产物缺少入口");
  const hash = digest(JSON.stringify([...files].map(([path, b]) => [path, digest(b)])));
  return { hash, files };
}

export async function staticServer(dir, id, expected, demo) {
  const { files, hash } = await assets(dir);
  check(expected === hash, "验收产物已变化");
  if (demo) {
    const html = files.get("/index.html").toString().replace("connect-src 'none'", "connect-src 'self'")
      .replace('<script src="app.js">', '<script src="demo.js"></script><script src="app.js">');
    check(html.includes('src="demo.js"'), "AgentDesk 前端缺少样例桥接入口");
    files.set("/index.html", Buffer.from(html));
    files.set("/demo.js", Buffer.from(demoClient));
  }
  const server = createServer(async (req, res) => {
    const fail = () => res.writeHead(404).end();
    if (req.headers.host !== "127.0.0.1:" + server.address()?.port) return fail();
    if (demo && req.url === "/api") {
      if (req.method !== "POST" || req.headers.origin !== "http://" + req.headers.host || req.headers["content-type"] !== "application/json") return fail();
      try {
        let size = 0;
        const parts = [];
        for await (const part of req) {
          if ((size += part.length) > 262144) return fail();
          parts.push(part);
        }
        const { action, payload } = JSON.parse(Buffer.concat(parts).toString());
        const reply = await demo.call(action, payload);
        return res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(reply));
      } catch { return fail(); }
    }
    if (req.method !== "GET") return fail();
    let path;
    try { path = decodeURIComponent(req.url.split("?")[0]); } catch { return fail(); }
    const info = path === "/__agentdesk_version";
    if (info && demo) try {
      if (!(await demo.call("snapshot", {})).result?.project) return fail();
    } catch { return fail(); }
    const body = info ? id + ":" + hash : files.get(path === "/" ? "/index.html" : path);
    if (!body) return fail();
    res.writeHead(200, { "Content-Type": info ? "text/plain" : mime[extname(path)] || (path === "/" ? "text/html" : "application/octet-stream"),
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'" });
    res.end(body);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return server;
}

async function serve({ feature, project, id, hash, backend }) {
  const dir = join(rootFor(feature, id), "web");
  let demo;
  if (backend) {
    const path = join(rootFor(feature, id), "backend");
    check((await assets(path, true)).hash === backend.hash, "验收 API 版本变化");
    demo = demoBackend(path, backend.image);
  }
  const server = await staticServer(dir, id, hash, demo).catch(e => { demo?.stop(); throw e; });
  const port = server.address().port;
  process.send({ port });
  const started = Date.now();
  const alive = () => {
    try {
      const { v7: v } = readOnly(db => {
        const f = JSON.parse(db.prepare("SELECT json FROM flows3 WHERE project=? AND id=?").get(project, feature)?.json);
        const policy = JSON.parse(db.prepare("SELECT policy FROM automation WHERE project=?").get(project)?.policy);
        check(!policy.paused && policy.revision === f.v7.revision && deliveryKey(preferences(db, project)) === deliveryKey(f.v7.settings));
        return f;
      });
      if (v?.state === "trial" && v.candidate?.id === id && v.candidate.web?.port === port && Date.now() - started < 86400000) return;
      if (v?.pending && Date.now() - started < 1200000) return;
    } catch {}
    clearInterval(timer);
    demo?.stop();
    server.close();
    server.closeAllConnections();
  };
  const timer = setInterval(alive, 5000);
}
if (import.meta.main && process.send) process.once("message", args => serve(args).catch(() => process.exit(1)));

async function startWeb(info) {
  const child = fork(fileURLToPath(import.meta.url), [], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: [], env: { PATH: toolPath, AGENT_DESK_HOME: home() } });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("timeout")), 12000);
      child.once("message", m => { clearTimeout(timer); resolve(m.port); });
      child.once("exit", () => { clearTimeout(timer); reject(Error("exit")); });
      child.once("error", reject);
      child.send(info);
    });
    child.disconnect();
    child.unref();
    return port;
  } catch {
    child.kill();
    check(false, "本机预览服务启动失败");
  }
}
async function healthy({ port, hash }, id) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const url = "http://127.0.0.1:" + port;
  const get = path => fetch(url + path, { redirect: "error", signal: AbortSignal.timeout(2500) });
  try {
    const meta = await get("/__agentdesk_version");
    if (!meta.ok || await meta.text() !== id + ":" + hash) return false;
    const page = await get("/");
    await page.body?.cancel();
    return page.ok;
  } catch { return false; }
}

// Only the designated output directory is writable on the host.
async function buildWeb({ cwd, image, settings, signal }, dest) {
  check(!cwd.includes(",") && !dest.includes(",") && /^sha256:[a-f0-9]{64}$/.test(image), "预览缺少固定的构建镜像");
  const name = "desk-build-" + randomUUID();
  const script = 'set -eu; mkdir /work/repo; cd /work/repo; tar -C /source --exclude=.git -cf /work/s.tar .; tar -xf /work/s.tar; ' +
    'if [ -d /opt/deps/node_modules ]; then ln -s /opt/deps/node_modules node_modules; fi; ' +
    'npm run "$1"; test -f "$2/index.html"; cp -R "$2/." /out/';
  try {
    await exec("docker", ["run", "--rm", "--name", name, "--network=none", "--read-only", "--cap-drop=ALL", "--pull=never",
      "--user=" + (process.platform === "linux" ? process.getuid() + ":" + process.getgid() : "1000:1000"), "--security-opt=no-new-privileges",
      "--memory=2g", "--cpus=2", "--pids-limit=256", "--tmpfs=/work:rw,exec,nosuid,size=1g,mode=1777", "--tmpfs=/tmp:rw,exec,nosuid,size=256m",
      "--env", "HOME=/tmp", "--mount", "type=bind,src=" + cwd + ",dst=/source,readonly", "--mount", "type=bind,src=" + dest + ",dst=/out",
      "--entrypoint", "/bin/sh", image, "-c", script, "build", settings.build, settings.output], { signal, timeout: 240000 });
  } catch {
    await exec("docker", ["rm", "-f", name], { timeout: 8000 }).catch(() => {});
    check(false, "Web 构建失败，请检查受信脚本、镜像和产物目录");
  }
}

async function signed(app) {
  await exec("codesign", ["--verify", "--deep", "--strict", app], { timeout: 20000 });
  const { stderr } = await exec("codesign", ["-d", "--verbose=4", app], { timeout: 10000 });
  const hash = /^CDHash=([a-f0-9]+)$/m.exec(stderr)?.[1];
  check(hash, "无法验证 Mac 签名");
  return hash;
}
const runningApps = new Map();
async function launchMac(root, probe, desk, signal) {
  const app = join(root, "Preview.app");
  const exe = (await exec("plutil", ["-extract", "CFBundleExecutable", "raw", join(app, "Contents/Info.plist")])).stdout.trim();
  check(exe && basename(exe) === exe, "缺少可运行的应用");
  const temp = join(root, "data");
  await mkdir(temp, { recursive: true, mode: 0o700 });
  const command = join(app, "Contents/MacOS", exe);
  const env = { PATH: toolPath, HOME: temp, AGENT_DESK_HOME: join(temp, "desk"), LANG: "en_US.UTF-8" };
  if (desk) {
    env.AGENT_DESK_SAMPLE_ROOT = join(temp, "sample");
    await mkdir(env.AGENT_DESK_SAMPLE_ROOT, { recursive: true, mode: 0o700 });
    if (probe) {
      const { stdout } = await exec(command, [], { cwd: root, signal, timeout: 20000,
        env: { ...env, AGENT_DESK_PROBE: "1" } });
      check(stdout.trim() === "AGENTDESK_READY", "AgentDesk 样例项目未通过启动检查");
      return;
    }
  }
  check(!runningApps.has(root), "验收版已打开，请切换到已运行的应用");
  const child = spawn(command, [], { cwd: root, detached: true, stdio: "ignore", env });
  if (!probe) {
    runningApps.set(root, child);
    child.once("close", () => runningApps.delete(root));
  }
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    setTimeout(resolve, 1800);
  });
  check(child.exitCode === null && !child.signalCode, "Mac 验收版启动后意外退出");
  if (probe) child.kill("SIGTERM");
  child.unref();
}
async function buildMac({ cwd, settings, signal, guard, id }, root) {
  check(process.platform === "darwin", "需要有本机授权的 macOS 宿主");
  const copy = join(root, "source"), dest = join(root, "Preview.app"), derived = join(root, "derived");
  const options = { cwd: copy, signal, timeout: 300000, maxBuffer: 8000000, env: { PATH: toolPath, HOME: root, AGENT_DESK_HOME: join(root, "data"), AGENT_DESK_SIGN_IDENTITY: "-" } };
  await cp(cwd, copy, { recursive: true, filter: path => basename(path) !== ".git" });
  guard();
  let bundle;
  if (settings.macScheme === "AgentDesk") {
    check(await kind(copy, "mac/build.sh") === "file" && await kind(copy, "build.mjs") === "file", "未找到 AgentDesk 构建入口");
    await exec("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], options);
    await exec(process.execPath, ["build.mjs"], options);
    guard();
    await exec("/bin/bash", ["mac/build.sh"], options);
    bundle = join(copy, "dist/AgentDesk.app");
  } else {
    await exec("xcodebuild", ["-scheme", settings.macScheme, "-configuration", "Debug", "-derivedDataPath", derived,
      "-destination", "platform=macOS", "CODE_SIGNING_ALLOWED=NO", "build"], options);
    const products = join(derived, "Build/Products/Debug");
    const apps = (await readdir(products)).filter(f => f.endsWith(".app"));
    check(apps.length === 1, "请使用只生成一个 macOS 应用的 Scheme");
    bundle = join(products, apps[0]);
  }
  guard();
  check(await realpath(bundle) === bundle, "Mac 产物路径不正确");
  await cp(bundle, dest, { recursive: true, verbatimSymlinks: true });
  const plist = join(dest, "Contents/Info.plist");
  await exec("plutil", ["-replace", "CFBundleIdentifier", "-string", "local.agentdesk.preview.c" + id.slice(0, 24), plist]);
  await exec("plutil", ["-replace", "CFBundleName", "-string", "验收版 " + id.slice(0, 8), plist]);
  await exec("codesign", ["--force", "--deep", "--sign", "-", dest], options);
  const hash = await signed(dest);
  guard();
  await launchMac(root, true, settings.macScheme === "AgentDesk", signal);
  return { hash };
}

export async function preparePreview(options) {
  const { id, feature, project, settings, guard } = options;
  const candidate = { id, target: settings.target, builtAt: iso() };
  if (settings.target === "workspace") return candidate;
  const root = rootFor(feature, id);
  await mkdir(base(), { recursive: true, mode: 0o700 });
  await mkdir(root, { mode: 0o700 });
  try {
    if (targets[settings.target].includes("mac")) candidate.mac = await buildMac(options, root);
    if (targets[settings.target].includes("web")) {
      guard();
      const web = join(root, "web");
      await mkdir(web);
      await buildWeb(options, web);
      const { hash } = await assets(web);
      let backend;
      if (await kind(options.cwd, "package.json") === "file" &&
        JSON.parse(await readFile(join(options.cwd, "package.json"), "utf8")).name === "agentdesk-team") {
        const dest = join(root, "backend");
        await mkdir(dest);
        for (const file of await readdir(join(options.cwd, "src"))) {
          if (file.endsWith(".mjs") && await kind(options.cwd, "src/" + file) === "file")
            await copyFile(join(options.cwd, "src", file), join(dest, file));
        }
        backend = { image: options.image, hash: (await assets(dest, true)).hash };
      }
      guard();
      const port = await startWeb({ feature, project, id, hash, backend });
      candidate.web = { hash, port, backend };
      check(await healthy(candidate.web, id), "本机服务健康检查失败");
    }
    return candidate;
  } catch (error) {
    if (settings.target === "web") {
      await rm(root, { recursive: true, force: true });
      error.safePreparation = true;
    }
    throw error;
  }
}
export async function probePreview(f, project, restore = false) {
  const { candidate: c, settings } = f.v7;
  check(c && c.id === f.v7.verified && c.target === settings.target, "候选已失效");
  const root = rootFor(f.id, c.id);
  if (targets[c.target].includes("mac")) check(c.mac?.hash === await signed(join(root, "Preview.app")), "Mac 验收版签名已变化");
  if (targets[c.target].includes("web")) {
    check(c.web?.hash, "网页构建记录缺失");
    if (!await healthy(c.web, c.id)) {
      check(restore, "网页预览已停止，请重新打开验收版");
      c.web.port = await startWeb({ feature: f.id, project, id: c.id, hash: c.web.hash, backend: c.web.backend });
      check(await healthy(c.web, c.id), "恢复预览失败");
    }
  }
  return c;
}
export async function openPreview(f, platform) {
  const c = f.v7.candidate;
  if (platform === "web" && c.web) return { url: "http://127.0.0.1:" + c.web.port + "/" };
  check(platform === "mac" && c.mac, "此平台没有可用验收版");
  await launchMac(rootFor(f.id, c.id), false, f.v7.settings.macScheme === "AgentDesk");
  return { launched: true };
}
export async function cleanupPreview(feature, c) {
  if (!c?.target || c.target === "workspace") return;
  const root = rootFor(feature, c.id), child = runningApps.get(root);
  const remove = () => rm(root, { recursive: true, force: true });
  if (child) child.once("close", () => remove().catch(() => {}));
  else await remove();
}
