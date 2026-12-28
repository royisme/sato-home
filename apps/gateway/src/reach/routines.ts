// A routine consumes its occurrence before any external work: a failure is never retried.
// A claimed occurrence becomes one input to the agent's own conversation `self`, written with the
// claim (k-routine-1, k-self-1); nothing here starts a task or reads a project.
//
// A row starts enabled (s-rtn-1): the agent calls `add` and the row is on. Telegram `/routines`
// still lists the row and turns it off or on through `setEnabled`'s compare-and-swap, so a replayed tap finds the value already changed and is answered as stale.
//
// A once routine may name its day (`days_from_today`, evo-c1): 0 is today in the owner's zone and a
// time already past today is refused (`past_due`), never pushed to tomorrow; a local time the
// spring-forward jump skips is refused too. A routine kept inside a space is bound to that space's
// stable key (`conv`), the turn that kept it (`source_seq`) and that call (`origin_call`, replayed
// idempotently). Every change to what runs or when (a cancel, an on or off, a fired occurrence) bumps
// `plan_revision`, so a fired occurrence's notification can tell the current plan from a superseded
// one; a title is not part of the plan and does not bump it. A legacy row starts at 0, a space-bound
// one at 1. Each change that took effect also writes one `routine_change` row in its own
// transaction (evo-review-fixes): the audit of who changed which routine, never its text.
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { append, type ThreadConv } from "../coordinator/journal";
import type { Stage } from "../ops/log";
import { localStamp, selfInputRow } from "../ops/wake";
import type { Notification } from "../types";
import type { Notifier } from "./notify";
import { dueAt, localDateTime, nextOccurrence, REMINDER_TEXT_CAP, type Repeat } from "./reminders";

type Row = {
  id: string;
  text: string;
  due_at: number;
  created_at: number;
  repeat: Repeat;
  repeat_time: string | null;
  repeat_weekday: number | null;
  enabled: number;
  title: string | null;
  /** The stable space key (`thread:id:<n>`) the routine is bound to; NULL for a global or legacy row. */
  conv: string | null;
  /** The plan version (evo-c1): bumped by every change of what runs or when, claimed with the fire; a title does not bump it. */
  plan_revision: number;
  /** The agent's reason for the routine, verbatim; NULL when none was given. */
  reason: string | null;
  /** The journal seq of the turn that kept the routine; NULL when nothing bound it. */
  source_seq: number | null;
  /** The idempotent call that kept the routine (`api.callId`); NULL outside a space. */
  origin_call: string | null;
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** One kept routine: the row's schedule, the text the controller wrote, and whether the owner enabled it. */
export type Routine = {
  id: string;
  /** The text the controller kept; the [routine] turn hands it back at the due time. */
  text: string;
  /** The agent's short name for the routine, its one line in the owner's /routines (k-rtntitle-1); absent on a row kept before it. */
  title?: string;
  /** Epoch milliseconds of the next occurrence. */
  dueAt: number;
  repeat: Repeat;
  repeatTime?: string;
  /** Sunday = 0, as Date.getUTCDay(). */
  repeatWeekday?: number;
  enabled: boolean;
  /** The space the routine is bound to, by its stable key; absent for a global or legacy routine. */
  conv?: string;
  /** The plan version (evo-c1): 1 for a new space-bound routine, 0 for a legacy row, bumped per change of the plan. */
  planRevision?: number;
  /** The agent's reason for keeping it, verbatim; absent when none was given. */
  reason?: string;
  /** The journal seq of the turn that kept it; absent when nothing bound it. */
  sourceSeq?: number;
  /** The call that kept it, the idempotency key of a replayed call; absent outside a space. */
  originCall?: string;
};

/** What `add` is asked to keep; every date is computed here, never by the model. */
export type RoutineAdd = {
  text: string;
  /** The agent's short name; at most 30 characters, held by the tool's schema. */
  title: string;
  repeat: Repeat;
  /** "HH:MM" in the owner's zone. */
  time: string;
  weekday?: number;
  /** Whole days from today in the owner's zone (0..366); only for `once` (evo-c1). */
  daysFromToday?: number;
  /** Why the agent keeps it, at most 300 characters; stored verbatim (trimmed). */
  reason?: string;
  /** The space a call inside it binds the routine to, by stable key. */
  conv?: ThreadConv;
  /** The journal seq of the calling turn; kept only when that seq has an event row. */
  sourceSeq?: number;
  /** The calling turn's call id; a replay with the same parameters returns the kept routine. */
  originCall?: string;
};

/** One claimed occurrence, as its [routine] input states it. */
export type FiredRoutine = {
  id: string;
  text: string;
  /** Epoch milliseconds of the occurrence that fired; a late one keeps the time it was due. */
  dueAt: number;
  repeat: Repeat;
};

export type RoutineAddResult =
  /** `replayed` is set when `originCall` named the call that already kept this routine. */
  | { added: true; routine: Routine; replayed?: boolean }
  | { added: false; reason: string };

export type RoutineTitleResult =
  | { set: true; routine: Routine }
  | { set: false; reason: string };

/** `once`, `daily` or `weekly on <day>`: the repeat as the input names it. */
const repeatPhrase = (fired: FiredRoutine, timeZone: string): string =>
  fired.repeat === "weekly" ? `weekly on ${localStamp(fired.dueAt, timeZone).split(" ")[0]}` : fired.repeat;

/**
 * The instant `days` days from today at `time` in `timeZone`, or why it cannot be kept (evo-c1):
 * a day count outside 0..366, a repeating routine, an unreadable time, a spring-forward jump over
 * the local time (checked by reading the computed instant back), or a time already past today.
 */
function daysDue(at: number, days: number, time: string, repeat: Repeat, timeZone: string): { due: number } | { refused: string } {
  if (!Number.isInteger(days) || days < 0 || days > 366) {
    return { refused: "days_from_today is a whole number from 0 to 366." };
  }
  if (repeat !== "once") {
    return { refused: `days_from_today is only for a once routine; a ${repeat} routine starts at its next occurrence.` };
  }
  const due = dueAt(at, days, time, timeZone);
  if (Number.isNaN(due)) return { refused: `${time} is not a 24-hour HH:MM time.` };
  // The same clock `dueAt` read, zero-padded: what the local reading must come back as.
  const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time)!;
  const [year, month, day] = localDateTime(at, timeZone).slice(0, 10).split("-").map(Number);
  const targetDay = new Date(Date.UTC(year!, month! - 1, day! + days)).toISOString().slice(0, 10);
  const expectedTime = `${clock[1]!.padStart(2, "0")}:${clock[2]!}`;
  const shown = localDateTime(due, timeZone);
  if (shown.slice(0, 10) !== targetDay || shown.slice(11, 16) !== expectedTime) {
    return { refused: `${expectedTime} does not occur on ${targetDay} in ${timeZone}: the clocks spring forward over it.` };
  }
  if (due <= at) {
    return { refused: `${shown} in ${timeZone} has already passed (past_due); name a future time or a later day.` };
  }
  return { due };
}

/** The [routine] input of one fired occurrence: the trigger's facts only (k-self-1). */
export function routineInput(fired: FiredRoutine, now: number, timeZone: string): string {
  return `[routine ${fired.id}] Due ${localStamp(fired.dueAt, timeZone)}; now ${localStamp(now, timeZone)}. `
    + `Repeat: ${repeatPhrase(fired, timeZone)}. Kept as: ${fired.text}`;
}

export type Routines = {
  /** Claim every due occurrence: each becomes one input row of `self`, written with its claim. */
  fireDue(): Promise<{ notifications: Notification[] }>;
  /** Keep a routine, enabled: the agent calls this. */
  add(input: RoutineAdd): Promise<RoutineAddResult>;
  /** The pending routines, soonest first: every one. */
  list(): Promise<Routine[]>;
  /** End a routine; false when no pending routine has that id. */
  cancel(id: string): Promise<boolean>;
  /** Give a pending routine the agent's title; its time, repeat, text and enabled value do not change. */
  setTitle(id: string, title: string): Promise<RoutineTitleResult>;
  /** Turn a row on or off by compare-and-swap on its enabled value; false when stale or gone. */
  setEnabled(id: string, from: boolean, to: boolean): Promise<boolean>;
  /** Remove a row whose enabled value still matches the button's; false when stale or gone. */
  delete(id: string, enabled: boolean): Promise<boolean>;
  /** One routine as a plain sentence, with whether it is enabled. */
  describe(routine: Routine): string;
};

/** What a `routine_change` row says (the audit: which routine, in which space, what happened, at which plan revision). */
type RoutineChange = "added" | "cancelled" | "renamed" | "enabled" | "disabled" | "deleted";

/** The audit row of one change that took effect, in the transaction of that change; no text or title (evo-review-fixes). */
const auditChange = (
  tx: SqliteExecutor,
  at: number,
  id: string,
  space: string | null,
  change: RoutineChange,
  revision: number,
): Promise<number> => append(tx, { at, kind: "routine_change", conv: null, payload: { id, space, change, revision } });

type ChangedRow = { conv: string | null; plan_revision: number };

export function createRoutines(deps: {
  database: SqliteDatabase;
  notifier: Notifier;
  now(): number;
  timeZone: string;
  onStage: Stage;
}): Routines {
  const routineOf = (row: Row): Routine => ({
    id: row.id,
    text: row.text,
    ...(row.title === null ? {} : { title: row.title }),
    dueAt: row.due_at,
    repeat: row.repeat,
    ...(row.repeat_time === null ? {} : { repeatTime: row.repeat_time }),
    ...(row.repeat_weekday === null ? {} : { repeatWeekday: row.repeat_weekday }),
    enabled: row.enabled === 1,
    ...(row.conv === null ? {} : { conv: row.conv }),
    planRevision: row.plan_revision ?? 0,
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(row.source_seq === null ? {} : { sourceSeq: row.source_seq }),
    ...(row.origin_call === null ? {} : { originCall: row.origin_call }),
  });

  return {
    async add(input) {
      const at = deps.now();
      const said = input.text.trim().replace(/\s+/g, " ");
      if (said.length === 0) return { added: false, reason: "the text is empty." };
      if (said.length > REMINDER_TEXT_CAP) {
        return {
          added: false,
          reason: `a routine's text is at most ${REMINDER_TEXT_CAP} characters; this one is ${said.length}.`,
        };
      }
      const title = input.title.trim().replace(/\s+/g, " ");
      if (title.length === 0) return { added: false, reason: "the title is empty." };
      if (input.repeat === "weekly" && input.weekday === undefined) {
        return { added: false, reason: "a weekly routine needs a weekday (mon..sun)." };
      }
      const time = input.time.trim();
      const reason = input.reason === undefined ? undefined : input.reason.trim();
      if (reason !== undefined && reason.length === 0) return { added: false, reason: "the reason is empty." };
      if (reason !== undefined && reason.length > 300) {
        return { added: false, reason: `the reason is at most 300 characters; this one is ${reason.length}.` };
      }
      // A replayed call finds its kept routine before any date is computed, and a once routine's day is
      // read from the kept row's own time: the same call on a later day is the same routine, not a
      // conflict or a past_due (evo-review-fixes).
      const originCall = input.originCall;
      const kept = originCall === undefined ? undefined : await deps.database.get<Row>(
        "SELECT * FROM ha_reminders WHERE kind = 'task' AND origin_call = ?", originCall,
      );
      const base = kept?.created_at ?? at;
      let due: number;
      if (input.daysFromToday !== undefined) {
        const named = daysDue(base, input.daysFromToday, time, input.repeat, deps.timeZone);
        if ("refused" in named) return { added: false, reason: named.refused };
        due = named.due;
      } else {
        due = nextOccurrence(base, time, input.repeat, input.weekday, deps.timeZone);
        if (Number.isNaN(due)) {
          return { added: false, reason: `${time} is not a 24-hour HH:MM time.` };
        }
      }
      // A bound source seq names a journal row; one that has none binds nothing rather than
      // failing the add (the column is a reference, evo-c1).
      const sourceSeq = input.sourceSeq !== undefined && Number.isInteger(input.sourceSeq) && input.sourceSeq >= 0
        && (await deps.database.get("SELECT seq FROM ha_events WHERE seq = ?", input.sourceSeq)) !== undefined
        ? input.sourceSeq
        : undefined;
      const repeatTime = input.repeat === "once" ? undefined : time;
      const repeatWeekday = input.repeat === "weekly" ? input.weekday : undefined;
      if (kept !== undefined) {
        const same = kept.text === said && kept.title === title && kept.repeat === input.repeat
          && (kept.repeat_time ?? undefined) === repeatTime
          && (kept.repeat_weekday ?? undefined) === repeatWeekday
          && (kept.conv ?? undefined) === (input.conv ?? undefined)
          && (kept.reason ?? undefined) === reason
          && (input.repeat !== "once" || kept.due_at === due);
        return same
          ? { added: true, routine: routineOf(kept), replayed: true }
          : { added: false, reason: `conflict: call ${originCall} already kept a different routine.` };
      }
      const routine: Routine = {
        id: `rt-${crypto.randomUUID()}`,
        text: said,
        title,
        dueAt: due,
        repeat: input.repeat,
        ...(repeatTime === undefined ? {} : { repeatTime }),
        ...(repeatWeekday === undefined ? {} : { repeatWeekday }),
        // A new row is on; the owner can turn it off in Telegram (s-rtn-1).
        enabled: true,
        ...(input.conv === undefined ? {} : { conv: input.conv }),
        // Legacy rows hold 0 (the column default); a space-bound plan starts at 1 (evo-c1).
        planRevision: input.conv === undefined ? 0 : 1,
        ...(reason === undefined ? {} : { reason }),
        ...(sourceSeq === undefined ? {} : { sourceSeq }),
        ...(originCall === undefined ? {} : { originCall }),
      };
      // `task_json` stays NULL: nothing but the text is kept, and no migration is needed.
      await deps.database.transaction(async (tx) => {
        await tx.run(
          `INSERT INTO ha_reminders
           (id, text, due_at, status, created_at, repeat, repeat_time, repeat_weekday, kind, enabled, task_json, title,
            conv, plan_revision, reason, source_seq, origin_call)
           VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, 'task', 1, NULL, ?, ?, ?, ?, ?, ?)`,
          routine.id,
          routine.text,
          routine.dueAt,
          at,
          routine.repeat,
          routine.repeatTime ?? null,
          routine.repeatWeekday ?? null,
          routine.title ?? null,
          routine.conv ?? null,
          routine.planRevision ?? 0,
          routine.reason ?? null,
          routine.sourceSeq ?? null,
          routine.originCall ?? null,
        );
        await auditChange(tx, at, routine.id, routine.conv ?? null, "added", routine.planRevision ?? 0);
      });
      return { added: true, routine };
    },

    async list() {
      const rows = await deps.database.all<Row>(
        `SELECT * FROM ha_reminders WHERE kind = 'task' AND status = 'pending'
          ORDER BY due_at, created_at`);
      return rows.map(routineOf);
    },

    async cancel(id) {
      const key = id.trim();
      return deps.database.transaction(async (tx) => {
        const row = await tx.get<ChangedRow>(
          `UPDATE ha_reminders SET status = 'cancelled', plan_revision = plan_revision + 1
           WHERE id = ? AND kind = 'task' AND status = 'pending' RETURNING conv, plan_revision`,
          key,
        );
        if (row === undefined) return false;
        await auditChange(tx, deps.now(), key, row.conv, "cancelled", row.plan_revision);
        return true;
      });
    },

    async setTitle(id, title) {
      const named = title.trim().replace(/\s+/g, " ");
      if (named.length === 0) return { set: false, reason: "the title is empty." };
      const key = id.trim();
      // A title is not part of what runs or when: the plan revision stays, so a fired occurrence
      // waiting for delivery is not superseded by a rename (evo-review-fixes).
      const changed = await deps.database.transaction(async (tx) => {
        const renamed = await tx.get<ChangedRow>(
          `UPDATE ha_reminders SET title = ? WHERE id = ? AND kind = 'task' AND status = 'pending'
           RETURNING conv, plan_revision`,
          named,
          key,
        );
        if (renamed !== undefined) await auditChange(tx, deps.now(), key, renamed.conv, "renamed", renamed.plan_revision);
        return renamed !== undefined;
      });
      // A row the owner deleted between the write and the read is gone: the same answer as no row.
      const row = changed ? await deps.database.get<Row>("SELECT * FROM ha_reminders WHERE id = ?", key) : undefined;
      return row === undefined
        ? { set: false, reason: `no routine has the id ${key}.` }
        : { set: true, routine: routineOf(row) };
    },

    async setEnabled(id, from, to) {
      return deps.database.transaction(async (tx) => {
        const row = await tx.get<ChangedRow>(
          `UPDATE ha_reminders SET enabled = ?, plan_revision = plan_revision + 1
           WHERE id = ? AND kind = 'task' AND status = 'pending' AND enabled = ?
           RETURNING conv, plan_revision`,
          to ? 1 : 0,
          id,
          from ? 1 : 0,
        );
        if (row === undefined) return false;
        await auditChange(tx, deps.now(), id, row.conv, to ? "enabled" : "disabled", row.plan_revision);
        return true;
      });
    },

    async delete(id, enabled) {
      return deps.database.transaction(async (tx) => {
        const row = await tx.get<ChangedRow>(
          `DELETE FROM ha_reminders WHERE id = ? AND kind = 'task' AND status = 'pending' AND enabled = ?
           RETURNING conv, plan_revision`,
          id,
          enabled ? 1 : 0,
        );
        if (row === undefined) return false;
        await auditChange(tx, deps.now(), id, row.conv, "deleted", row.plan_revision);
        return true;
      });
    },

    describe(routine) {
      const when = routine.repeat === "daily"
        ? `every day at ${routine.repeatTime}`
        : routine.repeat === "weekly"
          ? `every ${WEEKDAYS[routine.repeatWeekday!]} at ${routine.repeatTime}`
          : `once at ${localDateTime(routine.dueAt, deps.timeZone)} (${deps.timeZone})`;
      const named = routine.title === undefined ? "no title" : `title "${routine.title}"`;
      return `${routine.id}: ${named}, ${when}, "${routine.text}", `
        + `${routine.enabled ? "enabled" : "disabled (turn it on in Telegram /routines)"}.`;
    },

    async fireDue() {
      const notifications: Notification[] = [];
      const at = deps.now();
      const due = await deps.database.all<Row>(
        `SELECT * FROM ha_reminders
         WHERE kind = 'task' AND enabled = 1 AND status = 'pending' AND due_at <= ?
         ORDER BY due_at, rowid`, at,
      );
      for (const row of due) {
        const next = row.repeat === "once" ? row.due_at : nextOccurrence(
          at, row.repeat_time!, row.repeat, row.repeat_weekday ?? undefined, deps.timeZone,
        );
        // The claim and the input commit together: a restart can neither replay nor lose this occurrence.
        // The claim names the plan revision it fired from, so each occurrence is its own notification
        // row and task key (evo-c1): a still-pending earlier occurrence is never merged into this one.
        const preRevision = row.plan_revision ?? 0;
        const notification = await deps.database.transaction(async (tx) => {
          const claimed = await tx.runCounted(
            `UPDATE ha_reminders SET due_at = ?, status = ?, fired_at = ?, plan_revision = plan_revision + 1
             WHERE id = ? AND kind = 'task' AND enabled = 1 AND status = 'pending' AND due_at = ? AND plan_revision = ?`,
            next, row.repeat === "once" ? "fired" : "pending", at, row.id, row.due_at, preRevision,
          );
          if (claimed === 0) return undefined;
          // A late occurrence fires with its due time as a fact of the input, never skipped for lateness.
          const text = routineInput({ id: row.id, text: row.text, dueAt: row.due_at, repeat: row.repeat }, at, deps.timeZone);
          return deps.notifier.enqueue({
            ...selfInputRow(`routine:${row.id}:${preRevision}:${row.due_at}`, "routine", text),
            id: `n-routine-${row.id}-${preRevision}-${row.due_at}`,
            // The post-claim revision delivery re-reads: a later cancel, on or off or next
            // occurrence moves the row past it and the fired text is superseded, never told stale.
            routine: {
              id: row.id,
              scheduledAt: row.due_at,
              revision: preRevision + 1,
              ...(row.conv === null ? {} : { sourceConv: row.conv }),
              ...(row.source_seq === null ? {} : { sourceSeq: row.source_seq }),
            },
          }, tx);
        });
        if (notification !== undefined) notifications.push(notification);
      }
      return { notifications };
    },
  };
}
