// The self-wake and the start note (k-wake-1, k-self-1): the host's own timer, and the host's own
// start, each write one input to the agent's own conversation `self`: an outbox row of kind
// `self_input` that delivery takes to a turn there. The input states facts only: the timer woke it
// or the host started, the local time, the minutes since the owner's last input, whether the owner
// is at the Mac, and for a start the agent's own note. Whether to do or say anything is the model's;
// host code decides only when the input is written. `localStamp` is the one stamp every input states
// its times in. Callers: `voice-background.ts` (the wiring), `reach/routines.ts`,
// `ops/dream-turn.ts`, `controller/context.ts`, `owner-turn.ts`, `coordinator/post-note.ts`, tests.

import { join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { MEMORY_READ_CAP, readMemory, type Stage } from "../agent/memory";
import type { NewNotification, Notifier } from "../reach/notify";
import type { Presence } from "../reach/presence";
import type { Notification } from "../types";
import type { Label } from "../coordinator/threads";
import type { HostJob } from "./host-tick";
import { wakeDeltaLines, type WakeDelta } from "./wake-delta";

/** The owner's own input holds the wake back this long: ten minutes (k-wake-1). */
const OWNER_INPUT_HOLD_MS = 10 * 60 * 1000;

/** One input row of `self` (k-self-1): the writer's whole text, delivered to `self` once. */
export const selfInputRow = (taskId: string, via: NonNullable<Notification["via"]>, text: string): NewNotification => ({
  id: `n-${crypto.randomUUID()}`, taskId, revision: 0, kind: "self_input", via, text, priority: 2, conv: "self",
});

/** The parts of a wall clock in `timeZone`: weekday, date and HH:MM. */
const localParts = (epochMs: number, timeZone: string): Record<string, string> =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(epochMs))
      .map((part) => [part.type, part.value]),
  );

/** `Thursday 2026-11-05 14:00`: the local weekday YYYY-MM-DD HH:MM the input states times in. */
export const localStamp = (epochMs: number, timeZone: string): string => {
  const p = localParts(epochMs, timeZone);
  return `${p.weekday} ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};

/** The newest `owner_said` row read from `ha_events` (k-wakefact-1). */
export type LastOwnerMessage = { at: number; conv: string };

/** The agent's own wake choice read from `ha_wake` or `ha_wake_agenda` alongside its trigger timestamp (k-wakenext-1, k-proactive-1). */
export type WakeChoice = { setAt: number; note?: string | null };

/** Formats pending `ha_wake_agenda` items for a `self` turn so intervening turns see scheduled follow-ups (k-proactive-1). */
export async function wakeAgendaLine(database: SqliteDatabase, timeZone: string): Promise<string | undefined> {
  const rows = await database.all<{ slot: string; due_at: number; note: string | null }>(
    "SELECT slot, due_at, note FROM ha_wake_agenda ORDER BY due_at, slot LIMIT 12",
  );
  if (rows.length === 0) return undefined;
  const lines = rows.map(
    (r) => `- [${r.slot}] ${localStamp(r.due_at, timeZone)}${r.note !== null && r.note !== "" ? ` — ${r.note.slice(0, 200)}` : ""}`,
  );
  return ["[wake_agenda] Your scheduled self-wake agenda:", ...lines].join("\n");
}

/**
 * The [wake] input: the trigger's facts only; the turn's context carries the [tasks] and deferred lines.
 * The agent's wake note comes last (k-heartbeat-1).
 */
export function wakeInput(
  now: number,
  timeZone: string,
  owner: {
    lastOwner?: LastOwnerMessage;
    /** The text a conversation is named by (`threads.label`, k-spaceid-1): a thread as `thread:<name>`. */
    label: Label;
    present: boolean;
    choice?: WakeChoice;
    everyMinutes?: number;
    note?: { text: string; truncated: boolean };
    /** What changed since the last reply in `self` and the no-action streak (k-wakedelta-1). */
    delta?: WakeDelta;
  },
): string {
  const last = owner.lastOwner === undefined
    ? "The journal holds no message from the owner."
    : `The owner's last message was ${Math.floor((now - owner.lastOwner.at) / 60_000)} minutes ago, in ${owner.label(owner.lastOwner.conv)}.`;
  const why = owner.choice !== undefined
    ? `You set this wake in your turn of ${localStamp(owner.choice.setAt, timeZone)}.`
      + (owner.choice.note !== undefined && owner.choice.note !== null && owner.choice.note !== ""
        ? `\nYour note: ${owner.choice.note}`
        : "")
    : `The owner's period of ${owner.everyMinutes ?? 60} minutes set this wake.`;
  const facts = `[wake] The host's timer woke you; the owner did not ask for anything. Now ${localStamp(now, timeZone)}. `
    + `${last} The owner is ${owner.present ? "" : "not "}at the Mac. ${why}`
    + (owner.delta === undefined ? "" : `\n${wakeDeltaLines(owner.delta).join("\n")}`);
  if (owner.note === undefined) return facts;
  return `${facts}\nYour note for a wake, memory/wakeup.md:\n${owner.note.text}`
    + (owner.note.truncated ? `\n[truncated at ${MEMORY_READ_CAP} characters]` : "");
}

/**
 * The wake host job: one input to `self` when every general guard allows it: period non-zero, no
 * quiet hours and ten minutes without owner input (`ha_events`, k-wakefact-1). When the newest
 * `self` wake turn set a choice in `ha_wake` (`set_in = trigger.seq`), its `next_at` governs
 * (NULL means no timer wake); otherwise the owner's period counts from the later of `trigger.at`
 * and `ha_wake.last_wake_at` (k-wakenext-1). Firing clears any choice and records `last_wake_at`.
 */
export function wakeJobOf(deps: {
  database: SqliteDatabase;
  /** `config.wake.everyMinutes`; 0 turns the wake off. */
  everyMinutes(): number;
  /** True inside the quiet hours. */
  quiet(now: number): boolean;
  notifier: Pick<Notifier, "enqueue">;
  /** The announce hook (`controller.announce`): delivery takes the new row. */
  announce(notification: Notification): void | Promise<unknown>;
  input(now: number, lastOwner: LastOwnerMessage | undefined, choice: WakeChoice | undefined, delta?: WakeDelta): string;
  /** Reads the delta for the input (k-wakedelta-1); a failure logs `wake_delta_failed` and the wake goes on without it (E3). */
  readDelta?(): Promise<WakeDelta>;
  onStage?: Stage;
}): HostJob {
  return {
    name: "wake",
    run: async (now) => {
      const lastOwner = await deps.database.get<LastOwnerMessage>(
        "SELECT at, conv FROM ha_events WHERE kind = 'owner_said' ORDER BY seq DESC LIMIT 1",
      );
      const wakeRow = await deps.database.get<{
        last_wake_at: number;
        next_at: number | null;
        set_in: number | null;
        note: string | null;
      }>("SELECT last_wake_at, next_at, set_in, note FROM ha_wake WHERE id = 1");
      const trigger = await deps.database.get<{ seq: number; at: number }>(
        "SELECT seq, at FROM ha_events WHERE conv = 'self' AND kind = 'wake' ORDER BY seq DESC LIMIT 1",
      );
      const activeChoice =
        wakeRow !== undefined && wakeRow.set_in !== null && trigger !== undefined && wakeRow.set_in === trigger.seq
          ? { nextAt: wakeRow.next_at, setAt: trigger.at, note: wakeRow.note }
          : undefined;
      if (
        deps.everyMinutes() === 0 ||
        deps.quiet(now) ||
        (lastOwner !== undefined && now - lastOwner.at < OWNER_INPUT_HOLD_MS)
      ) return;
      const dueAgenda = await deps.database.all<{ slot: string; due_at: number; note: string | null; created_at: number }>(
        "SELECT slot, due_at, note, created_at FROM ha_wake_agenda WHERE due_at <= ? ORDER BY due_at, slot",
        now,
      );
      let choice: WakeChoice | undefined;
      if (dueAgenda.length > 0) {
        const joinedNotes = dueAgenda
          .flatMap((item) => {
            if (item.note === null || item.note === "") return [];
            return [item.slot === "default" ? item.note : `[${item.slot}] ${item.note}`];
          })
          .join("\n");
        choice = {
          setAt: dueAgenda[0]!.created_at,
          note: joinedNotes === "" ? null : joinedNotes,
        };
      } else if (activeChoice !== undefined) {
        if (activeChoice.nextAt === null || now < activeChoice.nextAt) return;
        choice = { setAt: activeChoice.setAt, note: activeChoice.note };
      } else {
        const candidates = [trigger?.at, wakeRow?.last_wake_at].filter((v): v is number => v !== undefined);
        const base = candidates.length === 0 ? undefined : Math.max(...candidates);
        if (base !== undefined && now - base < deps.everyMinutes() * 60_000) return;
      }
      let delta: WakeDelta | undefined;
      try {
        delta = await deps.readDelta?.();
      } catch (error) {
        deps.onStage?.("wake_delta_failed", { message: error instanceof Error ? error.message : String(error) });
      }
      // The wake time, cleared due agenda slots and the row commit together, so a restart never fires twice.
      const row = await deps.database.transaction(async (tx) => {
        if (dueAgenda.length > 0) {
          for (const item of dueAgenda) {
            await tx.run("DELETE FROM ha_wake_agenda WHERE slot = ? AND due_at <= ?", item.slot, now);
          }
        }
        await tx.run(
          `INSERT INTO ha_wake (id, last_wake_at, next_at, set_in, note)
           VALUES (1, ?, NULL, NULL, NULL)
           ON CONFLICT (id) DO UPDATE SET
             last_wake_at = excluded.last_wake_at,
             next_at = NULL,
             set_in = NULL,
             note = NULL`,
          now,
        );
        return deps.notifier.enqueue(selfInputRow("self:wake", "wake", deps.input(now, lastOwner, choice, delta)), tx);
      });
      await deps.announce(row);
    },
  };
}

/** The agent's wake note (k-heartbeat-1): memory/wakeup.md when it is read and not blank, else undefined. */
export function wakeNote(personaDir: string): { text: string; truncated: boolean } | undefined {
  const read = readMemory(join(personaDir, "memory"), "wakeup.md");
  return read.read && read.text.trim() !== "" ? { text: read.text, truncated: read.truncated } : undefined;
}

/** The start input (k-self-1): the host's facts, then the agent's own note for a start, verbatim. */
export function startInput(now: number, timeZone: string, present: boolean, note: { text: string; truncated: boolean }): string {
  return [
    `[wake] The host has just started; the owner did not ask for anything. Now ${localStamp(now, timeZone)}. The owner is ${present ? "" : "not "}at the Mac.`,
    "Your note for a wake, memory/wakeup.md:",
    note.text,
    ...(note.truncated ? [`[truncated at ${MEMORY_READ_CAP} characters]`] : []),
  ].join("\n");
}

/**
 * The start job (k-self-1): on its first tick, once per process, the agent's note `memory/wakeup.md`
 * becomes one input to `self`. A failed read, a blank note or a symlink writes no row; one stage line
 * `start_turn` counts the note's characters (0 for none).
 */
export function startJobOf(deps: {
  personaDir: string;
  presence: Pick<Presence, "reading">;
  notifier: Pick<Notifier, "enqueue">;
  /** The announce hook (`controller.announce`): delivery takes the new row. */
  announce(notification: Notification): void | Promise<unknown>;
  timeZone: string;
  onStage: Stage;
}): HostJob {
  let done = false;
  return {
    name: "start",
    run: async (now) => {
      if (done) return;
      done = true;
      const note = wakeNote(deps.personaDir);
      deps.onStage("start_turn", { note_chars: note === undefined ? 0 : note.text.length });
      if (note === undefined) return;
      const text = startInput(now, deps.timeZone, deps.presence.reading().present, note);
      await deps.announce(await deps.notifier.enqueue(selfInputRow("self:start", "wake", text)));
    },
  };
}
