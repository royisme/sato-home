// The night rule of s-quiet-1 and s-night-2: a result the owner is waiting for goes to the phone at
// once, even in quiet hours. The row stays in the night queue and nothing is spoken; the 8:00
// release is as it was. The facts are how the task began and the owner's last message.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Notification, StartedVia } from "../types";
import type { Presence } from "./presence";

/** What the night rule reads: the kind, how the task began and the owner's last message. */
export type NightFacts = {
  kind: Notification["kind"];
  startedVia?: StartedVia;
  lastOwnerInputAt?: number;
};

export type NightFactsDeps = {
  /** The task rows: a result's channel is its task's own `started_via` (s-night-2). */
  database: SqliteDatabase;
  /** The owner's last message: a result the owner is waiting for goes out at once. */
  presence: Pick<Presence, "lastOwnerInputAt">;
};

/**
 * The facts of one notification: a task that cannot be read is a task without a channel, and the
 * owner's own message still decides.
 */
export async function nightFacts(
  deps: NightFactsDeps,
  notification: Notification,
): Promise<NightFacts> {
  const task = await deps.database
    .get<{ started_via: StartedVia }>("SELECT started_via FROM ha_tasks WHERE id = ?", notification.taskId)
    .catch(() => undefined);
  const lastOwnerInputAt = deps.presence.lastOwnerInputAt();
  return {
    kind: notification.kind,
    ...(task === undefined ? {} : { startedVia: task.started_via }),
    ...(lastOwnerInputAt === undefined ? {} : { lastOwnerInputAt }),
  };
}
