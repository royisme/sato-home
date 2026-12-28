// The host's half of a session rotation handoff (agent/conversation.ts, docs/architecture.md 5):
// what still runs and what waits for the owner, read from the rows, never from the model. The notes
// a fresh context needs are not here: every turn carries them in the `recent-notes` section.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { TERMINAL_SQL } from "./tasks";
import type { PendingRequest, TaskController } from "./tools";

/** One line per item and at most ten: the rest of the note is the model's own handoff. */
const MAX_ITEMS = 10;

/**
 * The host's lines for a rotation handoff: the requests waiting for the owner, then the
 * non-terminal tasks by id and state. Empty when there is nothing to carry, so the handoff stays
 * the model's alone.
 */
export function createHandoffNote(
  database: SqliteDatabase,
  controller: Pick<TaskController, "requests">,
): () => Promise<string> {
  return async () => {
    const tasks = await database.all<{ id: string; state: string }>(
      `SELECT id, state FROM ha_tasks WHERE state NOT IN (${TERMINAL_SQL})
       ORDER BY created_at DESC, rowid DESC LIMIT ${MAX_ITEMS}`,
    );
    let requests: PendingRequest[] = [];
    try {
      requests = (await controller.requests?.()) ?? [];
    } catch {
      // A rotation must not fail because the approval rows could not be read.
    }
    // The requests come first: a full task list must not crowd out what waits for the owner.
    const lines = [
      ...requests.map(
        (request) => `- request ${request.requestId} on task ${request.taskId}: ${request.prompt}`,
      ),
      ...tasks.map((task) => `- task ${task.id}: ${task.state}`),
    ].slice(0, MAX_ITEMS);
    return lines.length === 0 ? "" : ["[host state]", ...lines].join("\n");
  };
}
