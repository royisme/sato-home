// How a pending ask_owner question and the task's time cap live together (evo-p1-fix). The cap is
// asked while the executor is still parked on the question, and it bumps the task's revision: the
// question stays answerable while only the cap moved the task, the task waits while either row is
// open, and a cap that stops the task takes the question with it.
// Callers: `questions.ts` (the claim), `question-delivery.ts` (the restart hold), `tasks.ts` (the
// cap's answer), `approvals.ts` (its expiry) and `run-task.ts` (the cap stop).

import type { SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import type { TaskHandle } from "../executor/types";

/**
 * Whether the task, at `revision`, is still waiting on this pending question: the row's own
 * revision, or one that only time caps moved — no newer request of another kind, no steer since
 * the question, and no newer cap that was denied or ran out. In the caller's transaction.
 */
export async function stillAsked(
  tx: SqliteExecutor,
  question: { task: string; task_revision: number; created_at: number },
  revision: number,
): Promise<boolean> {
  if (revision === question.task_revision) return true;
  const { task, task_revision: asked, created_at: at } = question;
  const row = await tx.get<{ capped: number }>(
    `SELECT EXISTS (SELECT 1 FROM ha_requests WHERE task = ? AND kind = 'time_cap' AND task_revision > ?)
       AND NOT EXISTS (SELECT 1 FROM ha_requests WHERE task = ? AND task_revision > ?
         AND (kind <> 'time_cap' OR status NOT IN ('pending', 'approved')))
       AND NOT EXISTS (SELECT 1 FROM ha_task_events WHERE task = ? AND kind = 'steer' AND created_at > ?) AS capped`,
    task, asked, task, asked, task, at,
  );
  return row?.capped === 1;
}

/**
 * The cap stops the task, so nobody answers its open question, and an answer not yet sent is never
 * sent (a `sending` one is left alone: its outcome is unknown). In the caller's transaction; returns
 * the pending ids to release after the commit.
 */
export async function invalidateQuestions(tx: SqliteExecutor, taskId: string, at: number): Promise<string[]> {
  await tx.run(
    `UPDATE ha_requests SET ask_delivery = 'abandoned'
      WHERE task = ? AND kind = 'question' AND status = 'answered' AND ask_delivery = 'ready'`,
    taskId,
  );
  const rows = await tx.all<{ id: string }>(
    `UPDATE ha_requests SET status = 'invalidated', answered_at = ?, ask_delivery = 'abandoned'
      WHERE task = ? AND kind = 'question' AND status = 'pending' RETURNING id`,
    at, taskId,
  );
  return rows.map((row) => row.id);
}

/** Unpark the executor from invalidated questions. A restart's stand-in has no executor parked, and its `choose` would start one. */
export const releaseQuestions = (handle: TaskHandle | undefined, ids: string[]): void => {
  if (handle?.held) return;
  for (const id of ids) handle?.choose?.(id, undefined);
};
