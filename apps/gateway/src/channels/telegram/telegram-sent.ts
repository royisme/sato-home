// The bot's sent Telegram message log (k-tgreplyto-1): maps each sent `message_id` in the owner's
// private chat to its journal row `seq` and optional task id in `ha_tg_sent`, resolves the task(s)
// behind a recorded message from the journal and `ha_notifications`, and wraps the Telegram wake port.
//
// Callers: `run.ts`, `channels/telegram/telegram-channel.ts`, and tests.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { titleOf } from "../../agent/task-model";
import type { DeliveryPort } from "../../coordinator/delivery";
import type { Telegram } from "./telegram";

export type SentRow = { seq: number; task?: string };
export type SentTask = { id: string; title: string };
export type SentReply = { seq: number; tasks: SentTask[] };

export type SentLog = {
  record(messageIds: number[], seq: number, task?: string): Promise<void>;
  find(messageId: number): Promise<SentRow | undefined>;
};

const parsePayload = (raw: string): Record<string, unknown> => {
  try {
    const value = JSON.parse(raw);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export function createSentLog(database: SqliteDatabase): SentLog {
  return {
    async record(messageIds, seq, task) {
      if (messageIds.length === 0) return;
      const placeholders = messageIds.map(() => "(?, ?, ?)").join(", ");
      const params = messageIds.flatMap((id) => [id, seq, task ?? null]);
      await database.run(`INSERT OR REPLACE INTO ha_tg_sent (message_id, seq, task) VALUES ${placeholders}`, ...params);
    },
    async find(messageId) {
      const row = await database.get<{ seq: number; task: string | null }>(
        "SELECT seq, task FROM ha_tg_sent WHERE message_id = ?",
        messageId,
      );
      if (row === undefined) return undefined;
      return row.task === null ? { seq: row.seq } : { seq: row.seq, task: row.task };
    },
  };
}

/**
 * Resolves the distinct tasks behind one recorded Telegram message in the order found: the sent
 * row's own `task` if set, else the non-null `task` of each `command` row whose `payload.id` starts
 * with `<seq>:` and, when the row at `seq` is a `wake`, each `ha_notifications` row in its `payload.rows`.
 */
export async function sentTasks(database: SqliteDatabase, sent: SentRow): Promise<SentTask[]> {
  const ids = new Set<string>();
  if (sent.task !== undefined && sent.task !== "") {
    ids.add(sent.task);
  } else {
    const prefix = `${sent.seq}:`;
    const commands = await database.all<{ task: string; payload: string }>(
      "SELECT task, payload FROM ha_events WHERE kind = 'command' AND task IS NOT NULL AND json_extract(payload, '$.id') LIKE ? ORDER BY seq",
      `${prefix}%`,
    );
    for (const row of commands) {
      const payload = parsePayload(row.payload);
      if (typeof payload.id === "string" && payload.id.startsWith(prefix)) ids.add(row.task);
    }
    const trigger = await database.get<{ kind: string; payload: string }>(
      "SELECT kind, payload FROM ha_events WHERE seq = ?",
      sent.seq,
    );
    if (trigger?.kind === "wake") {
      const rows = parsePayload(trigger.payload).rows;
      if (Array.isArray(rows)) {
        for (const rowId of rows) {
          if (typeof rowId !== "string") continue;
          const note = await database.get<{ task: string }>(
            "SELECT task FROM ha_notifications WHERE id = ?",
            rowId,
          );
          if (note !== undefined) ids.add(note.task);
        }
      }
    }
  }
  const tasks: SentTask[] = [];
  for (const id of ids) {
    const row = await database.get<{ title: string | null; objective: string }>(
      "SELECT title, objective FROM ha_tasks WHERE id = ?",
      id,
    );
    if (row !== undefined) tasks.push({ id, title: titleOf(row) });
  }
  return tasks;
}

/** Looks up one sent Telegram message and its tasks; `undefined` when never recorded. */
export async function findSentReply(database: SqliteDatabase, messageId: number): Promise<SentReply | undefined> {
  const found = await createSentLog(database).find(messageId);
  if (found === undefined) return undefined;
  return { seq: found.seq, tasks: await sentTasks(database, found) };
}

/** The Telegram `DeliveryPort` (`run.ts`): records every sent chunk's id against the `wake` row's seq. */
export function telegramDeliveryPort(
  telegram: () => Pick<Telegram, "send"> | undefined,
  sent: Pick<SentLog, "record">,
  onRecordFailed?: (error: unknown) => void,
): DeliveryPort {
  return {
    async send(text, meta) {
      const client = telegram();
      if (client === undefined) return { ok: false, reason: "Telegram is not configured" };
      const result = await client.send(text, { markdown: true });
      if (result.ok && meta !== undefined) {
        try {
          await sent.record(result.messageIds, meta.seq);
        } catch (error) {
          onRecordFailed?.(error);
        }
      }
      return result;
    },
  };
}
