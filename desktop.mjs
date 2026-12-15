import { serve, sweepJobCopies } from "./store.mjs";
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
// Clear task copies left by runs that were stopped before they could clean up.
sweepJobCopies().catch(() => {});
await serve();
