import { boundProject } from "./bridge.mjs";
import { DatabaseSync } from "node:sqlite";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { sensitive, agentDeskHome, projectId } from "./events.mjs";
import { routeDefaults } from "./roles.mjs";
import { approvedRoute } from "./catalog.mjs";

// Read a new committed snapshot on every call. Only route metadata crosses
// this boundary. No project paths, free-form descriptions or commands.
export function routesFor(projectPath) {
  const path = realpathSync(projectPath);
  const db = new DatabaseSync(join(agentDeskHome(), "desk.sqlite"), {
    readOnly: true,
  });
  try {
    db.exec("PRAGMA busy_timeout=3000");
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='projectLinks'").get())
      boundProject(db, projectId(path));
    const row = db
      .prepare("SELECT agents FROM projects WHERE id=? AND path=?")
      .get(projectId(path), path);
    if (!row) throw new Error("项目未接入");
    const agents = JSON.parse(row.agents);
    if (!Array.isArray(agents)) throw new Error("无效名册");
    const entries = new Map();
    for (const a of agents) {
      if (
        !/^[a-zA-Z0-9_.:-]{1,120}$/.test(a?.id) ||
        typeof a.id !== "string" ||
        entries.has(a.id)
      )
        throw new Error("无效或重复的成员 ID");
      if (sensitive.test(a.id)) continue;
      try {
        const route = approvedRoute(a, routeDefaults);
        if (a.account !== undefined && a.account !== "default") {
          if (route.provider !== "claude" || a.account !== "secondary")
            throw new Error("无效账号");
          entries.set(a.id, Object.freeze({ ...route, account: a.account }));
        } else entries.set(a.id, route);
      } catch {
        entries.set(a.id, { error: "invalid_route" });
      }
    }
    return Object.fromEntries(entries);
  } finally {
    db.close();
  }
}
export function readRoute(projectPath, role) {
  const routes = routesFor(projectPath);
  if (!Object.hasOwn(routes, role) || routes[role].error) throw new Error("成员未配置");
  return routes[role];
}
