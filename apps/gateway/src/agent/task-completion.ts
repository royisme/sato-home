// The end of a task (s-done-2): `finishTask` runs no host check — the executor verifies its own
// work and says so in its result, and the owner hears that result alone — and says one
// notification; `notifyTask` writes one durable notification row
// (`ha_notifications`) and announces it through the hook the scheduler wired.
// Who calls this file: agent/tasks.ts only — `SqliteTaskController.notify` and `.finish` delegate
// here, and `finishTask` reaches this file's own `notifyTask` for its notifications. It depends on
// task-model.ts for the shared options and row types, never on tasks.ts:
//
//   tasks.ts -> task-completion.ts -> task-model.ts

import type { SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import type { Notification } from "../types";
import { splitFileLines } from "./deliverables";
import type { ResultEvent, SqliteTaskControllerOptions, TaskRow } from "./task-model";

/**
 * The result text as one closed sentence (s-done-1): a text that already ends in sentence
 * punctuation — English or Chinese — keeps its own ending; anything else gets the one period it
 * lacks.
 */
const closedSentence = (text: string): string => (/[.!?。！？]$/.test(text) ? text : `${text}.`);

/**
 * A question or an approval whose request already left `pending` (answered on the page, expired,
 * invalidated) while its card was being sent: the notice would announce a request nobody can answer
 * and nothing would ever acknowledge it (evo-review-fixes). Read in the transaction that inserts.
 */
const requestEnded = async (
  transaction: SqliteExecutor,
  kind: Notification["kind"],
  requestId: string | undefined,
): Promise<boolean> => {
  if (requestId === undefined || (kind !== "question" && kind !== "approval_needed")) return false;
  const request = await transaction.get<{ status: string }>("SELECT status FROM ha_requests WHERE id = ?", requestId);
  return request?.status !== "pending";
};

/**
 * Write one notification and say it: the row is the durable record (`ha_notifications`), `announce`
 * is what m2-g routes to the scheduler. Callers: `finishTask`, and `run-task.ts` (through the
 * controller's `notify`) for an approval and for a task that ran into `needs_attention`.
 *
 * With a notifier (r-b) the row is the notifier's: it decides the priority, merges a newer result
 * into an older row and holds the night queue back; without one the row is written here.
 * A question or an approval whose request is no longer pending writes no row and says nothing: it
 * returns `undefined`.
 */
export async function notifyTask(
  options: SqliteTaskControllerOptions,
  taskId: string,
  kind: Notification["kind"],
  text: string,
  requestId?: string,
): Promise<Notification | undefined> {
  const at = options.now();
  const notifier = options.notifier;
  // With a notifier (r-b) the row is the notifier's: it decides the priority, merges a newer
  // result into an older row and holds the night queue back. It takes this transaction's executor
  // (a nested transaction would deadlock), so the request's status and the row are one write.
  if (notifier !== undefined) {
    const notification = await options.database.transaction(async (transaction) => {
      const task = await transaction.get<{ revision: number; hop: number }>(
        "SELECT revision, hop FROM ha_tasks WHERE id = ?",
        taskId,
      );
      if (task === undefined) throw new Error(`unknown task ${taskId}`);
      if (await requestEnded(transaction, kind, requestId)) return undefined;
      return notifier.enqueue(
        {
          id: `n-${crypto.randomUUID()}`,
          taskId,
          revision: task.revision,
          kind,
          ...(requestId === undefined ? {} : { requestId }),
          text,
          priority: kind === "completed" ? 2 : 1,
          // k-hop-1: the task's end, failure and findings carry the count of the turn that started it.
          hop: task.hop,
        },
        transaction,
      );
    });
    if (notification === undefined) return undefined;
    await options.announce?.(notification);
    return notification;
  }
  const notification = await options.database.transaction(async (transaction) => {
    const task = await transaction.get<{ revision: number }>(
      "SELECT revision FROM ha_tasks WHERE id = ?",
      taskId,
    );
    if (task === undefined) throw new Error(`unknown task ${taskId}`);
    if (await requestEnded(transaction, kind, requestId)) return undefined;
    const made: Notification = {
      id: `n-${crypto.randomUUID()}`,
      taskId,
      revision: task.revision,
      kind,
      ...(requestId === undefined ? {} : { requestId }),
      text,
    };
    await transaction.run(
      `INSERT INTO ha_notifications
          (id, task, revision, kind, priority, payload, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      made.id,
      taskId,
      made.revision,
      kind,
      kind === "completed" ? 2 : 1,
      JSON.stringify(made),
      at,
    );
    return made;
  });
  if (notification === undefined) return undefined;
  await options.announce?.(notification);
  return notification;
}

/**
 * The end of a task, called by `run-task.ts` (through the controller's `finish`) right after the
 * result is recorded: start the project's preview and say one notification. No project check
 * command runs here for any task (s-done-2) — whether and how to verify the work is the
 * executor's own judgment, and the brief tells it so — so the row honestly records `unchecked`
 * and writes no verification_json, check exit code or output tail. A late result (after a
 * cancel, or after the task already ended) creates nothing.
 */
export async function finishTask(
  options: SqliteTaskControllerOptions,
  taskId: string,
  result: ResultEvent,
): Promise<void> {
  // A FILE line is for the phone's file sender, never for a voice or a notification.
  const resultText = splitFileLines(result.text).text;
  const row = await options.database.get<TaskRow & { worktree_path: string | null }>(
    "SELECT * FROM ha_tasks WHERE id = ?",
    taskId,
  );
  if (row === undefined) throw new Error(`unknown task ${taskId}`);
  // The event just recorded is the newest one; its `late` flag is what `record` decided.
  const last = await options.database.get<{ late: number }>(
    "SELECT late FROM ha_task_events WHERE task = ? ORDER BY seq DESC LIMIT 1",
    taskId,
  );
  if (last?.late === 1) return;
  // A cancelled task is the owner's own stop; it is not worth a notification.
  if (row.state === "cancelled") return;
  if (row.state === "failed") {
    // A failed task's work was verified by no one either, so its row is as honest (s-done-2):
    // `unchecked`, no verification record.
    await options.database.run("UPDATE ha_tasks SET acceptance_state = 'unchecked' WHERE id = ?", taskId);
    // The result text is the whole message (s-done-1): no uuid, no English frame — the row's kind
    // already says it failed, and the executor wrote the text in the owner's language.
    await notifyTask(options, taskId, "failed", closedSentence(resultText));
    return;
  }
  if (row.state !== "completed") return;

  // Nothing here verified the work, so nothing may claim it did (s-done-2): `unchecked` is the
  // honest row, with no verification record of its own.
  await options.database.run("UPDATE ha_tasks SET acceptance_state = 'unchecked' WHERE id = ?", taskId);
  await notifyTask(options, taskId, "completed", closedSentence(resultText));
}
