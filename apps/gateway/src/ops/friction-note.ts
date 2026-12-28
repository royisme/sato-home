// The friction note host job (k-frictionfacts-1): on the host tick, at most every ten minutes, reads the F4 facts
// of the last 7 days (agent/friction-facts.ts) and, for each command head that began bash calls in 3 or more
// distinct tasks and has no note in the last 14 days, writes one `self_input` row for `self` stating that fact.
// The `ha_friction_notes` row and the input row commit together, so a restart never sends the same note twice.
// The note states the head, the count, the task ids and the window, and nothing to do (K3).
//
// Caller: `voice-background.ts`. A test passes a temp database, the real notifier and a recording announce hook.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { frictionFacts, type FrictionRow } from "../agent/friction-facts";
import type { Stage } from "../agent/memory";
import type { Notifier } from "../reach/notify";
import type { Notification } from "../types";
import type { HostJob } from "./host-tick";
import { selfInputRow } from "./wake";

/** The window the F4 note counts tasks in. */
export const F4_WINDOW_DAYS = 7;
/** A head noted this recently is not noted again. */
export const F4_COOLDOWN_MS = 14 * 86_400_000;
/** The facts are read at most this often; the host tick runs every 30 s. */
export const FRICTION_CHECK_MS = 10 * 60_000;
/** Task ids the note lists; the rest are counted. */
const NOTE_TASKS = 10;

/** The note for one F4 row: facts only. */
export function frictionNoteInput(row: Pick<FrictionRow, "key" | "tasks">): string {
  const shown = row.tasks.slice(0, NOTE_TASKS).join(", ");
  const more = row.tasks.length > NOTE_TASKS ? ` and ${row.tasks.length - NOTE_TASKS} more` : "";
  return [
    `[friction] In the last ${F4_WINDOW_DAYS} days the command head "${row.key}" began bash calls in ${row.tasks.length} distinct tasks: ${shown}${more}.`,
    "A head is a command's first two words after a leading cd.",
    "The owner did not ask for anything.",
  ].join(" ");
}

export function frictionJobOf(deps: {
  database: SqliteDatabase;
  notifier: Pick<Notifier, "enqueue">;
  /** The announce hook (`controller.announce`): delivery takes the new row. */
  announce(notification: Notification): void | Promise<unknown>;
  onStage: Stage;
}): HostJob {
  let checkedAt = -Infinity;
  return {
    name: "friction",
    run: async (now) => {
      if (now - checkedAt < FRICTION_CHECK_MS) return;
      checkedAt = now;
      const rows = (await frictionFacts(deps.database, { now, days: F4_WINDOW_DAYS })).filter((row) => row.signal === "F4");
      for (const row of rows) {
        const queued = await deps.database.transaction(async (tx) => {
          const prior = await tx.get<{ last_at: number }>("SELECT last_at FROM ha_friction_notes WHERE kind = 'f4' AND key = ?", row.key);
          if (prior !== undefined && now - prior.last_at < F4_COOLDOWN_MS) return undefined;
          await tx.run(
            `INSERT INTO ha_friction_notes (kind, key, first_at, last_at) VALUES ('f4', ?, ?, ?)
             ON CONFLICT (kind, key) DO UPDATE SET last_at = excluded.last_at`,
            row.key, now, now,
          );
          return deps.notifier.enqueue(selfInputRow(`self:friction:f4:${row.key}`, "wake", frictionNoteInput(row)), tx);
        });
        if (queued === undefined) continue;
        await deps.announce(queued);
        deps.onStage("friction_note", { kind: "f4", tasks: row.tasks.length });
      }
    },
  };
}
