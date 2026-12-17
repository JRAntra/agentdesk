// Task board removal: button state, dialog text and the confirmed request. These are hints only.
// The backend (src/queue.mjs removeTasks) decides whether a task may be removed.
export const removeBusy = "任务正在执行，请先停止后再移除";
export const removeReadOnly = "共享历史记录只读，无法移除：该需求在别处执行，本机没有执行记录";
export const removeConfirm = "确定移除该任务？此操作不可撤销";
// Mirrors the backend: shared history executed elsewhere (a requirement or subtask with a ticket and no local execution) is read-only.
// Other shared tasks can be removed; their own ticket and checkpoint files in .agentdesk/ go with them.
export const readOnlyHistory = (t) => !!t?.shared && !!(t.isRequirement || t.parentId) && !t.localExecution;
export function removal(t) {
  if (t?.status === "running" || t?.status === "queued") return { allowed: false, hint: removeBusy };
  if (readOnlyHistory(t)) return { allowed: false, hint: removeReadOnly };
  return { allowed: true, hint: "移除任务" };
}
const inflight = new Set();
// Called only from the dialog's confirm button. Cancelling just closes the dialog.
// Sends at most one request per task at a time. run shows backend errors as they are.
export async function confirmRemoval({ task, projectId, busy, run }) {
  if (busy || !task || !removal(task).allowed || inflight.has(task.id)) return undefined;
  inflight.add(task.id);
  try {
    return await run("removeTask", { project: projectId, id: task.id });
  } finally {
    inflight.delete(task.id);
  }
}

// Editing follows the manual task workflow. An idle requirement can be
// selected for removal without gaining any edit or acceptance permissions.
export const editable = t => !t.isRequirement && !t.parentId && removal(t).allowed;
export function boardPermissions(tasks) {
  const blocked = new Set(tasks.filter(t => !removal(t).allowed).map(t => t.id));
  const running = new Set(tasks.filter(t => t.status === "running" || t.status === "queued").map(t => t.id));
  for (const t of tasks) if (t.parentId) {
    if (blocked.has(t.id)) blocked.add(t.parentId);
    if (running.has(t.parentId)) blocked.add(t.id);
  }
  const deletable = t => !blocked.has(t.id);
  return { deletable, selectable: t => editable(t) || deletable(t) };
}

export function deletionPreview(tasks, chosen) {
  const selected = new Set(chosen.map(t => t.id));
  return tasks.filter(t => selected.has(t.id) || selected.has(t.parentId)).map(t => ({
    id: t.id, title: t.title, parentId: t.parentId ?? null, updatedAt: t.updatedAt,
    ticketVersion: t.ticketVersion ?? null, linked: !selected.has(t.id),
  }));
}
