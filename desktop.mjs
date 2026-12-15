import { serve } from "./store.mjs";
import { recover } from "./queue.mjs";
import { kick } from "./worker.mjs";

function resume() {
  try {
    for (const { projectId, id } of recover()) kick(projectId, id);
  } catch {
    console.error("暂时无法检查派工队列，稍后重试");
  }
}
resume();
setInterval(resume, 30000).unref();
await serve();
