// k-taskcap-1: the task's active execution clock, persisted on its `ha_tasks` row. The one-hour time cap counts
// only time the task spends `running`; a spell in `waiting_user` (an approval or a question the owner has not
// answered yet) and any time with no driver (a restart, a usage-limit park) are not counted.
//
// Two columns hold it: `active_ms`, the running time already banked, and `active_since`, the epoch ms the
// current running spell began (NULL while the clock is paused). Every helper is one SQL statement, so a write
// queues behind the others on the same database and needs no transaction.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { TaskState } from "../types";

type Db = Pick<SqliteDatabase, "run" | "get">;

/** Starts the clock; a clock that already runs keeps its own start (idempotent). */
export const startActiveClock = async (db: Db, taskId: string, now: number): Promise<void> => {
  await db.run("UPDATE ha_tasks SET active_since = ? WHERE id = ? AND active_since IS NULL", now, taskId);
};

/** Banks the running spell into `active_ms` and stops the clock; a paused clock is left as it is. */
export const pauseActiveClock = async (db: Db, taskId: string, now: number): Promise<void> => {
  await db.run(
    `UPDATE ha_tasks SET active_ms = active_ms + MAX(0, ? - active_since), active_since = NULL
       WHERE id = ? AND active_since IS NOT NULL`,
    now,
    taskId,
  );
};

/** The clock follows the task's state: it runs while the task is `running` and is paused in every other state. */
export const syncActiveClock = async (db: Db, taskId: string, state: TaskState | undefined, now: number): Promise<void> => {
  if (state === "running") await startActiveClock(db, taskId, now);
  else await pauseActiveClock(db, taskId, now);
};

/** The active time so far: the banked time plus the current running spell. 0 for an unknown task. */
export const readActiveMs = async (db: Db, taskId: string, now: number): Promise<number> => {
  const row = await db.get<{ active_ms: number; active_since: number | null }>(
    "SELECT active_ms, active_since FROM ha_tasks WHERE id = ?",
    taskId,
  );
  if (row === undefined) return 0;
  return row.active_ms + (row.active_since === null ? 0 : Math.max(0, now - row.active_since));
};

/** A fresh active budget (the owner allowed one more hour): nothing banked, running from `now` when `running`. */
export const resetActiveClock = async (db: Db, taskId: string, now: number, running = true): Promise<void> => {
  await db.run("UPDATE ha_tasks SET active_ms = 0, active_since = ? WHERE id = ?", running ? now : null, taskId);
};

/**
 * A restart's pass (agent/recover.ts): a clock the previous process left running is paused. The spell is
 * banked only up to the task's newest stored event (never past `now`, never before the spell began), so the
 * time the gateway was down is not counted, and the banked `active_ms` is kept for the resumed session.
 */
export const pauseStaleClock = async (db: Db, taskId: string, now: number): Promise<void> => {
  await db.run(
    `UPDATE ha_tasks
        SET active_ms = active_ms + MAX(0, MIN(?, MAX(active_since,
              COALESCE((SELECT MAX(e.created_at) FROM ha_task_events e WHERE e.task = ha_tasks.id), active_since)))
            - active_since),
            active_since = NULL
      WHERE id = ? AND active_since IS NOT NULL`,
    now,
    taskId,
  );
};
