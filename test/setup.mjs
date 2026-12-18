// Isolated HOME, data folder and fake model CLIs. Import first: modules read the environment on load.
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
export const root = realpathSync(mkdtempSync(join(tmpdir(), "agentdesk-test-")));
const home = join(root, "home"), bin = join(home, ".local", "bin");
mkdirSync(bin, { recursive: true });
const tools = ["claude", "codex", "agy"];
if (process.argv[1] !== fileURLToPath(new URL("./workflow-docker.mjs", import.meta.url))) tools.push("docker");
for (const c of tools) { copyFileSync(new URL("fake-cli.cjs", import.meta.url), join(bin, c)); chmodSync(join(bin, c), 0o755); }
Object.assign(process.env, { HOME: home, AGENT_DESK_HOME: join(root, "desk"), PATH: bin + ":" + process.env.PATH });
export const log = join(home, "calls.jsonl");
// Public fixture for root-level acceptance cases. Use only the temporary store.
export async function mountDesk(t, {web=false, desk}={}) {
  const {JSDOM}=await import("jsdom"), {applyClient}=await import("../src/store.mjs");
  const {readFileSync}=await import("node:fs"), {setTimeout:delay}=await import("node:timers/promises");
  const w=new JSDOM('<div id="root"></div>',{runScripts:"outside-only",url:"http://localhost/",pretendToBeVisual:true}).window;
  t.after(()=>w.close());
  const errors=[];
  w.addEventListener("error", e=>errors.push(e.error));
  w.HTMLElement.prototype.scrollTo=()=>{};
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  w.HTMLDialogElement.prototype.close=function(){this.open=false;};
  w.agentDeskWeb=web;
  w.desk=desk ?? ((action,payload)=>applyClient(action,payload,{kick(){},chat(){}}));
  const wait=async fn=>{
    for(let i=0;i<250;i++){
      if(errors.length) throw errors[0];
      const result=fn();
      if(result) return result;
      await delay(15);
    }
    throw Error("Timed out: "+String(fn));
  };
  const all=s=>[...w.document.querySelectorAll(s)];
  const button=text=>all("button").find(e=>e.textContent.trim()===text);
  const click=async el=>{
    const target=typeof el==="string"?button(el):el;
    if(!target || target.disabled) throw Error("Missing or disabled: "+el);
    target.click();
    await delay(30);
  };
  w.eval(readFileSync(new URL("../dist/app.js",import.meta.url),"utf8"));
  await wait(()=>button("任务看板") || w.document.querySelector(".welcome"));
  // A project name may start with the caption of a group. Scope to disclosures.
  const disclosure=caption=>all('aside button[aria-expanded],aside summary').find(el=>{
    const text=el.textContent.trim();
    return text.startsWith(caption) && !/^\p{Letter}/u.test(text.slice(caption.length));
  });
  const modelRows=()=>all("main button.model-row");
  return {w,wait,all,button,click,disclosure,modelRows};
}
// A small git project: one source file with two constants and a test script.
export function project(name = "proj") {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/app.js"), "// Chat limits.\nconst keep = 300;\nconst shown = 80;\nexport function summarize(tasks) {\n  return tasks.slice(0, keep).map((t) => t.title);\n}\n" +
    Array.from({ length: 120 }, (_, i) => "export const filler" + i + " = " + i + ";").join("\n") + "\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, scripts: { test: "node -e 0" } }));
  const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...a], { cwd: dir });
  g("init", "-q", "-b", "main"); g("add", "."); g("commit", "-qm", "init");
  return dir;
}
