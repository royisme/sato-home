// Reminders (docs/second-brain.md section 3): "remind me at 5pm to call mom" is a plain row in
// `ha_reminders`, and the host's existing 30 s loop fires a due row into a notification row, which
// the normal contact path speaks. No Pi Durable task and no LLM tick per reminder: the table is
// the whole state and the loop is the only clock.
//
// Two rules shape this file:
// - Each occurrence fires once: `fireDue` claims its due time and enqueues its notification in
//   one transaction. A series stays pending at its next local occurrence; runs missed by more than
//   an hour are skipped without a notification.
// - What the owner said is kept as they said it, capped and refused rather than guessed: a time in
//   the past, one past a year or a 301st pending reminder is refused with a reason the model can
//   repeat. The clock the model needs is `nowLine()`, so it never has to invent a date.
// - A reminder names its conversation (`to`, k-reminderto-2): the row keeps it, every fired
//   occurrence carries it, and `describe` states it. A row from before k-reminderto-2 with none
//   keeps the old path until step C.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { createStageLog } from "../ops/log";
import type { Notification } from "../types";
import type { Notifier } from "./notify";

/** One reminder's text cap: a sentence the owner would say, not a paragraph. */
export const REMINDER_TEXT_CAP = 300;

/** How far ahead a reminder may be asked for: a year and a day, so "next year" fits. */
export const REMINDER_HORIZON_MS = 366 * 24 * 60 * 60 * 1000;

/** How many pending reminders one owner keeps; the oldest refusal reason names it. */
export const REMINDER_PENDING_CAP = 50;

/** How many pending reminders `list` returns: one tool result stays small. */
export const REMINDER_LIST_CAP = 10;

const stage = createStageLog("reach/reminders.ts");
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export type Repeat = "once" | "daily" | "weekly";

/** The conversations a reminder may name as where it is told when it is due (k-reminderto-2). */
export type ReminderTo = "page" | "device" | "telegram";

/** A row of `ha_reminders`. */
export type Reminder = {
  id: string;
  text: string;
  /** Epoch milliseconds the owner asked for. */
  dueAt: number;
  status: "pending" | "fired" | "cancelled";
  createdAt: number;
  /** When the 30 s loop last fired it. */
  firedAt?: number;
  repeat: Repeat;
  repeatTime?: string;
  /** Sunday = 0, as Date.getUTCDay(). */
  repeatWeekday?: number;
  /** The conversation the reminder is told in when it is due; absent on rows kept before k-reminderto-2. */
  to?: ReminderTo;
};

export type AddReminderResult =
  | { added: true; reminder: Reminder }
  | { added: false; reason: string };

export type Reminders = {
  /** Keep a reminder or series; recurring times start at the next future occurrence. A `to` names the conversation it is told in. */
  add(text: string, dueAt: number, repeat?: Repeat, weekday?: number, to?: ReminderTo): Promise<AddReminderResult>;
  /** The pending reminders, soonest first, at most `REMINDER_LIST_CAP`. */
  list(): Promise<Reminder[]>;
  /** Drop one pending reminder; `false` when no pending row has that id. */
  cancel(id: string): Promise<boolean>;
  /**
   * Fire due occurrences: one-offs become `fired`, series advance, and notifications are
   * enqueued in the same transaction. The notifications come back for the caller to announce through
   * the same path a task's notification takes (`main.ts`, the 30 s loop).
   */
  fireDue(): Promise<Notification[]>;
  /** The current local date-time and offset, one line for a tool result. */
  nowLine(): string;
  /** The instant of "HH:MM" `days` days from today in the owner's zone; NaN when unreadable. */
  dueAt(days: number, time: string): number;
  /** One reminder as a plain sentence. */
  describe(reminder: Reminder): string;
};

export type ReminderDeps = {
  database: SqliteDatabase;
  /** The rows a fired reminder becomes: the same table, priority and payload a task's result uses. */
  notifier: Notifier;
  /** Epoch milliseconds; a test pins the clock. */
  now(): number;
  /** `config.quietHours.timeZone`: the zone the owner's spoken times mean. */
  timeZone: string;
};

type Row = {
  id: string;
  text: string;
  due_at: number;
  status: string;
  created_at: number;
  fired_at: number | null;
  repeat: Repeat;
  repeat_time: string | null;
  repeat_weekday: number | null;
  /** The conversation it is told in when it is due; NULL on rows kept before k-reminderto-2. */
  conv: string | null;
};

const reminderOf = (row: Row): Reminder => ({
  id: row.id,
  text: row.text,
  dueAt: row.due_at,
  status: row.status as Reminder["status"],
  createdAt: row.created_at,
  ...(row.fired_at === null ? {} : { firedAt: row.fired_at }),
  repeat: row.repeat,
  ...(row.repeat_time === null ? {} : { repeatTime: row.repeat_time }),
  ...(row.repeat_weekday === null ? {} : { repeatWeekday: row.repeat_weekday }),
  // A boundary: the column holds only a `to` the tool's schema validated when the row was written.
  ...(row.conv === null ? {} : { to: row.conv as ReminderTo }),
});

/** The fields of a wall clock in `timeZone`, with the zone's own offset from UTC. */
const clockParts = (epochMs: number, timeZone: string): Record<string, string> =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "longOffset",
    })
      .formatToParts(new Date(epochMs))
      .map((part) => [part.type, part.value]),
  );

/**
 * `2026-11-05T17:00:00-05:00`: the local time the owner means, with the offset the model needs to
 * hand an unambiguous `when` back. A zone on UTC formats its offset as "GMT", which becomes +00:00.
 */
export function localDateTime(epochMs: number, timeZone: string): string {
  const parts = clockParts(epochMs, timeZone);
  const offset = (parts.timeZoneName ?? "GMT").replace("GMT", "") || "+00:00";
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00${offset}`;
}

/**
 * The instant of `time` ("HH:MM", 24 h) on the day `days` after today in `timeZone`. The model
 * only names the day count and the clock time; the date and the zone offset are computed here
 * (owner rule: nothing that is calculated comes from the model). NaN for an unreadable time or a
 * day count that is not a whole number from 0 up.
 */
export function dueAt(nowMs: number, days: number, time: string, timeZone: string): number {
  const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  if (clock === null || !Number.isInteger(days) || days < 0) return Number.NaN;
  const today = clockParts(nowMs, timeZone);
  // Calendar arithmetic on the date alone, so a daylight-saving change cannot shift the day.
  const day = new Date(Date.UTC(+today.year, +today.month - 1, +today.day + days));
  const asUtc = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), +clock[1]!, +clock[2]!);
  // Move by the zone's offset at that instant; once more, in case the first move crossed a DST edge.
  let epoch = asUtc;
  for (let i = 0; i < 2; i++) {
    const shown = clockParts(epoch, timeZone);
    const wall = Date.UTC(+shown.year, +shown.month - 1, +shown.day, +shown.hour, +shown.minute);
    epoch -= wall - asUtc;
  }
  return epoch;
}

/** `17:00` in the owner's zone: what `describe` shows a reminder's time as. */
const localTimeOfDay = (epochMs: number, timeZone: string): string => {
  const parts = clockParts(epochMs, timeZone);
  return `${parts.hour}:${parts.minute}`;
};

/** Skip directly to a future local occurrence, including after an outage spanning several runs. */
export function nextOccurrence(at: number, time: string, repeat: Repeat, weekday: number | undefined, zone: string): number {
  const localDay = new Date(`${localDateTime(at, zone).slice(0, 10)}T00:00:00Z`).getUTCDay();
  const days = repeat === "weekly" ? (weekday! - localDay + 7) % 7 : 0;
  const next = dueAt(at, days, time, zone);
  return next > at ? next : dueAt(at, days + (repeat === "weekly" ? 7 : 1), time, zone);
}

export function createReminders(deps: ReminderDeps): Reminders {
  const { database, notifier, timeZone } = deps;

  const pendingCount = async () =>
    (await database.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ha_reminders WHERE kind = 'say' AND status = 'pending'",
    ))?.n ?? 0;

  return {
    dueAt: (days, time) => dueAt(deps.now(), days, time, timeZone),
    async add(text, requestedAt, repeat = "once", weekday, to) {
      const at = deps.now();
      const said = text.trim().replace(/\s+/g, " ");
      if (said.length === 0) return { added: false, reason: "the reminder is empty." };
      if (said.length > REMINDER_TEXT_CAP) {
        return {
          added: false,
          reason: `a reminder is at most ${REMINDER_TEXT_CAP} characters; this one is ${said.length}.`,
        };
      }
      if (!Number.isFinite(requestedAt)) return { added: false, reason: "the time is not a date." };
      if (repeat === "weekly" && weekday === undefined) {
        return { added: false, reason: "a weekly reminder needs a weekday (mon..sun)." };
      }
      const repeatTime = repeat === "once" ? undefined : localTimeOfDay(requestedAt, timeZone);
      const dueAt = repeatTime === undefined ? requestedAt : nextOccurrence(at, repeatTime, repeat, weekday, timeZone);
      if (dueAt <= at) return { added: false, reason: "that time has already passed." };
      if (dueAt > at + REMINDER_HORIZON_MS) {
        return { added: false, reason: "a reminder is at most a year ahead." };
      }
      if ((await pendingCount()) >= REMINDER_PENDING_CAP) {
        return {
          added: false,
          reason: `there are already ${REMINDER_PENDING_CAP} reminders waiting; cancel one first.`,
        };
      }
      const reminder: Reminder = {
        id: `rem-${crypto.randomUUID()}`,
        text: said,
        dueAt,
        status: "pending",
        createdAt: at,
        repeat,
        ...(repeatTime === undefined ? {} : { repeatTime }),
        ...(repeat === "weekly" ? { repeatWeekday: weekday! } : {}),
        ...(to === undefined ? {} : { to }),
      };
      await database.run(
        `INSERT INTO ha_reminders (id, text, due_at, status, created_at, repeat, repeat_time, repeat_weekday, conv)
         VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
        reminder.id,
        reminder.text,
        reminder.dueAt,
        reminder.createdAt,
        reminder.repeat,
        reminder.repeatTime ?? null,
        reminder.repeatWeekday ?? null,
        reminder.to ?? null,
      );
      return { added: true, reminder };
    },

    async list() {
      const rows = await database.all<Row>(
        `SELECT * FROM ha_reminders WHERE kind = 'say' AND status = 'pending'
          ORDER BY due_at, created_at LIMIT ?`,
        REMINDER_LIST_CAP,
      );
      return rows.map(reminderOf);
    },

    async cancel(id) {
      const changed = await database.runCounted(
        "UPDATE ha_reminders SET status = 'cancelled' WHERE id = ? AND kind = 'say' AND status = 'pending'",
        id.trim(),
      );
      return changed > 0;
    },

    async fireDue() {
      const at = deps.now();
      const due = await database.all<Row>(
        `SELECT * FROM ha_reminders WHERE kind = 'say' AND status = 'pending' AND due_at <= ?
          ORDER BY due_at, rowid`,
        at,
      );
      if (due.length === 0) return [];
      // Claim the due time as well as the status: a series remains pending after advancing.
      return database.transaction(async (transaction) => {
        const fired: Notification[] = [];
        for (const row of due) {
          const repeating = row.repeat !== "once";
          const missed = repeating && at - row.due_at > 60 * 60 * 1000;
          const next = repeating ? nextOccurrence(at, row.repeat_time!, row.repeat, row.repeat_weekday ?? undefined, timeZone) : row.due_at;
          const claimed = await transaction.runCounted(
            `UPDATE ha_reminders SET status = ?, due_at = ?, fired_at = ?
             WHERE id = ? AND status = 'pending' AND due_at = ?`,
            repeating ? "pending" : "fired",
            next,
            missed ? row.fired_at : at,
            row.id,
            row.due_at,
          );
          if (claimed === 0) continue;
          if (missed) {
            stage("reminder_missed", { id: row.id, due_at: row.due_at, next_due_at: next });
            continue;
          }
          fired.push(
            await notifier.enqueue(
              {
                // The synthetic id keeps a reminder out of every task's rows: it merges only with
                // itself, and nothing reads it as a `ha_tasks` row.
                id: `n-${crypto.randomUUID()}`,
                taskId: `reminder:${row.id}`,
                revision: 0,
                kind: "reminder",
                text: `Reminder: ${row.text}`,
                // A completion's place in the order: a reminder is not urgent.
                priority: 2,
                // The conversation the agent named for it (k-reminderto-1); a row that names none
                // keeps the old path. A repeating row keeps its `conv` across occurrences.
                ...(row.conv === null ? {} : { conv: row.conv as ReminderTo }),
              },
              transaction,
            ),
          );
        }
        return fired;
      });
    },

    nowLine() {
      return `Now is ${localDateTime(deps.now(), timeZone)} (${timeZone}).`;
    },

    describe(reminder) {
      const when = reminder.repeat === "daily"
        ? `every day at ${reminder.repeatTime}`
        : reminder.repeat === "weekly"
          ? `every ${WEEKDAYS[reminder.repeatWeekday!]} at ${reminder.repeatTime}`
          : `${localDateTime(reminder.dueAt, timeZone).slice(0, 10)} at ${localTimeOfDay(reminder.dueAt, timeZone)}`;
      return `${reminder.id}: ${when}, "${reminder.text}"${reminder.to === undefined ? "" : `, to ${reminder.to}`}.`;
    },
  };
}
