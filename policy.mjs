import { randomUUID } from "node:crypto";
import { sensitive } from "./events.mjs";
export const defaults = {
  level: 0,
  paused: false,
  paths: [],
  files: [],
  test: "",
  base: "main",
  repo: "",
  workflow: "",
  verifyUrl: "",
  image: "",
};
// A project test image built by 辅助配置: agentdesk-test/<project id>:<dependency hash>.
export const projectImage = /^agentdesk-test\/[a-f0-9]{20}:[a-f0-9]{12}$/;
export function check(ok, message = "请核对自动化设置") {
  if (!ok) throw Object.assign(new Error(message), { publicReason: message });
}
export function safePath(p) {
  return (
    typeof p === "string" &&
    p.length <= 240 &&
    p
      .split("/")
      .every(
        (name) =>
          /^[a-zA-Z0-9_@-][a-zA-Z0-9_@.-]*$/.test(name) &&
          !/^(node_modules|vendor|credentials|secrets?|id_rsa|package(-lock)?\.json|npm-shrinkwrap\.json|Dockerfile|Jenkinsfile)$|\.(pem|p12|key|env|pfx|crt|kdbx|db|sqlite|lock)$/i.test(
            name,
          ) &&
          !name.endsWith("."),
      ) &&
    !sensitive.test(p)
  );
}
export const within = (p, paths) =>
  safePath(p) && paths.some((dir) => p === dir || p.startsWith(dir + "/"));
export function validate(data, confirmed) {
  const level = data?.level;
  check(
    Number.isInteger(level) && level >= 0 && level <= 5 && typeof data.paused === "boolean",
  );
  const p = { ...defaults, level, paused: data.paused };
  for (const key of ["test", "base", "repo", "workflow", "verifyUrl", "image"]) {
    const v = data[key] ?? defaults[key];
    check(typeof v === "string" && v.length <= 256 && !sensitive.test(v));
    p[key] = v;
  }
  for (const key of ["paths", "files"]) {
    const values = data[key] ?? [];
    check(Array.isArray(values) && values.length <= 25);
    p[key] = [
      ...new Set(values.map((f) => (typeof f === "string" ? f.replace(/\/$/, "") : f))),
    ];
    check(p[key].every(safePath), "仅允许安全的相对路径，排除隐藏文件、凭据和依赖配置");
  }
  check(!p.image || projectImage.test(p.image), "测试镜像无效，请用「辅助配置」重新构建");
  if (level && !p.paused) {
    check(confirmed === true, "请先确认本次授权");
    check(
      p.files.length && p.files.every((file) => within(file, p.paths)),
      "请列出授权目录内的上下文文件",
    );
    if (level >= 3)
      check(/^[a-zA-Z0-9_][\w.:-]{0,70}$/.test(p.test), "请填写单个 npm 脚本名");
    if (level >= 4)
      check(
        /^[\w-]+\/[\w-][\w.-]*$/.test(p.repo) &&
          /^[\w-][\w./-]*$/.test(p.base) &&
          !p.base.includes("..") &&
          !/prod|\bprd\b/i.test(p.base),
        "请核对 GitHub 仓库与目标分支",
      );
    if (level === 5) {
      const u = URL.parse(p.verifyUrl);
      check(
        p.base === "main" &&
          /^[\w-]+[\w.-]*\.ya?ml$/.test(p.workflow) &&
          u?.protocol === "https:" &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash &&
          u.hostname.includes(".") &&
          !/prod|\bprd\b|localhost/i.test(p.workflow + u.href),
        "L5 只支持 main 上的预发布工作流与公开 HTTPS 验证地址",
      );
    }
  }
  return { ...p, revision: randomUUID() };
}
export function policyFor(db, id) {
  const row = db.prepare("SELECT policy FROM automation WHERE project=?").get(id);
  return row ? JSON.parse(row.policy) : { ...defaults };
}
export function authorize(db, project, id, implement, routes, retry) {
  const prev = db
    .prepare("SELECT * FROM permits WHERE project=? AND id=?")
    .get(project, id);
  const policy = policyFor(db, project);
  if (retry && prev?.revision) {
    check(
      !prev.started ||
        !!db
          .prepare(
            "SELECT 1 FROM flows3 WHERE project=? AND id=? AND json_extract(json,'$.phase')='CREATED' AND json_extract(json,'$.workspace') IS NOT NULL AND json_extract(json,'$.sha') IS NULL AND NOT coalesce(json_extract(json,'$.shipping'),0)",
          )
          .get(project, id),
      "本次已进入仓库执行，请先核对历程，按需新建需求，避免重复推送",
    );
    check(policy.revision === prev.revision, "授权已变更，请按当前设置重新提交新需求");
    implement = true;
  }
  if (implement) {
    check(policy.level > 0 && !policy.paused && policy.revision, "项目自动化未启用");
    if (policy.level >= 2)
      check(
        ["fullstack", "review"].every((r) => routes[r]?.provider),
        "请先配置全栈与独立审查成员",
      );
    if (policy.level >= 3) check(routes.tester?.provider, "请先配置独立测试成员");
  }
  const accounts = Object.fromEntries(
    Object.entries(routes)
      .filter(([, r]) => r.provider && !r.error)
      .map(([role, r]) => [role, r.account ?? "default"]),
  );
  db.prepare(
    "INSERT OR REPLACE INTO permits(project,id,revision,accounts) VALUES(?,?,?,?)",
  ).run(project, id, implement ? policy.revision : null, JSON.stringify(accounts));
}
