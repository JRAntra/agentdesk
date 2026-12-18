// The AgentDesk web preview talks to the candidate's actual backend, never the
// user's database. A disconnected disposable container owns its sample project.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { check } from "./util.mjs";

export function demoBackend(dir, image) {
  check(!dir.includes(",") && /^sha256:[a-f0-9]{64}$/.test(image), "未锁定样例服务镜像");
  const name = "desk-demo-" + randomUUID();
  const child = spawn("docker", ["run", "-i", "--name", name, "--rm", "--pull=never", "--network=none", "--read-only",
    "--cap-drop=ALL", "--security-opt=no-new-privileges", "--memory=512m", "--pids-limit=96", "--cpus=1",
    "--user=" + (process.platform === "linux" ? process.getuid() + ":" + process.getgid() : "1000:1000"),
    "--mount", "type=bind,src=" + dir + ",dst=/backend,readonly", "--tmpfs=/tmp:rw,exec,nosuid,size=128m",
    "-e", "HOME=/tmp", "-e", "AGENT_DESK_HOME=/tmp/data", "-e", "AGENT_DESK_SAMPLE_ROOT=/tmp/demo",
    "--entrypoint", "/bin/sh", image, "-c", "mkdir /tmp/demo && exec node /backend/desktop.mjs"], { stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map();
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    child.stdin.destroy();
    child.kill();
    for (const reply of pending.values()) reply({ error: "样例服务已停止" });
    spawn("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 8000 }).on("error", () => {});
  };
  child.once("error", stop);
  child.once("exit", stop);
  child.stdin.on("error", stop);
  createInterface({ input: child.stdout }).on("line", line => {
    try {
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg);
    } catch { stop(); }
  });
  const call = (action, payload) => new Promise((resolve, reject) => {
    if (closed || pending.size >= 10) return reject(Error("unavailable"));
    const id = randomUUID();
    const timeout = setTimeout(() => { pending.delete(id); reject(Error("timeout")); }, 8000);
    pending.set(id, msg => {
      pending.delete(id);
      clearTimeout(timeout);
      resolve(msg);
    });
    child.stdin.write(JSON.stringify({ id, action, payload }) + "\n");
  });
  return { call, stop };
}
export const demoClient = 'window.agentDeskWeb=true;window.desk=async(action,payload={})=>{const r=await fetch("/api",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action,payload})});if(!r.ok)throw Error("样例服务不可用");const data=await r.json();if(data.error)throw Error(data.error);return data.result}';
