// `set_next_wake` (k-wakenext-1, k-proactive-1): lets `self` schedule named wake slots on the host's
// timer (`ha_wake_agenda`), or ask for no default timer wake until another input begins a turn of
// `self`, with an optional note kept verbatim. Scheduled agenda slots survive intervening `self`
// turns (`input`, `idle`, `routine`) until they fire or are explicitly cleared.
//
// Caller: `wiring/tasks.ts`, registered beside `createPostNote`. A test passes a temp database,
// a clock, a zone and an `everyMinutes` reader.

import { defineTool } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { localStamp } from "../ops/wake";
import { nextOccurrence } from "../reach/reminders";
import { NOTE_CHARS } from "./post-note";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** Valid wake agenda slot identifier: 1..40 lowercase ASCII letters, digits, `.`, `_` or `-`; never spaces or empty. */
const SLOT_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

const parseTriggerSeq = (callId: string): number | undefined => {
  const match = /^(\d+)(?::|$)/.exec(callId);
  if (match === null) return undefined;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) ? seq : undefined;
};

export type NextWakeDeps = {
  database: SqliteDatabase;
  now(): number;
  timeZone: string;
  everyMinutes(): number;
};

export function createNextWake(deps: NextWakeDeps) {
  return defineTool({
    name: "set_next_wake",
    description:
      "Set when the host's timer next wakes you in self. Give at (HH:MM, the owner's zone; the next time it comes) or minutes from now; give neither to ask for no timer wake on the default slot, or to clear a named slot. For the default slot (slot omitted or 'default'), the choice holds until the next turn of self begins, after which the timer returns to the owner's period. A named slot (1..40 of a-z, 0-9, '.', '_', '-', other than 'default') persists across intervening self turns until it fires or is cleared. note comes back to you word for word when that wake fires. Quiet hours hold a timer wake until they end. Returns a receipt. Available only in self; refused in other conversations.",
    parameters: obj({
      at: opt(str()),
      minutes: opt(int({ minimum: 1 })),
      note: opt(str({ maxLength: NOTE_CHARS })),
      slot: opt(str({ minLength: 1, maxLength: 40 })),
    }),
    replay: "safe",
    execute: async (args, api) => {
      if (args.at !== undefined && args.minutes !== undefined) {
        return text("refused: give at or minutes, not both.");
      }
      const slot = args.slot ?? "default";
      if (!SLOT_NAME.test(slot)) {
        return text('refused: slot must be 1 to 40 characters of a-z, 0-9, ".", "_" or "-", starting with a letter or digit.');
      }
      const now = deps.now();
      let nextAt: number | null;
      if (args.at !== undefined) {
        const candidate = nextOccurrence(now, args.at, "once", undefined, deps.timeZone);
        if (Number.isNaN(candidate)) return text(`refused: ${args.at} is not a 24-hour HH:MM time.`);
        nextAt = candidate;
      } else if (args.minutes !== undefined) {
        nextAt = now + args.minutes * 60_000;
      } else {
        nextAt = null;
      }
      const setIn = parseTriggerSeq(api.callId);
      if (setIn === undefined) return text("refused: set_next_wake requires a turn trigger.");
      const note = args.note === undefined || args.note === "" ? null : args.note;

      await deps.database.transaction(async (tx) => {
        if (slot === "default") {
          await tx.run(
            `INSERT INTO ha_wake (id, last_wake_at, next_at, set_in, note)
             VALUES (1, 0, ?, ?, ?)
             ON CONFLICT (id) DO UPDATE SET
               next_at = excluded.next_at,
               set_in = excluded.set_in,
               note = excluded.note`,
            nextAt,
            setIn,
            note,
          );
          return;
        }
        if (nextAt === null) {
          await tx.run("DELETE FROM ha_wake_agenda WHERE slot = ?", slot);
          return;
        }
        await tx.run(
          `INSERT INTO ha_wake_agenda (slot, due_at, note, set_in, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (slot) DO UPDATE SET
             due_at = excluded.due_at,
             note = excluded.note,
             set_in = excluded.set_in,
             created_at = excluded.created_at`,
          slot,
          nextAt,
          note,
          setIn,
          now,
        );
      });

      const slotLabel = slot === "default" ? "" : ` (slot ${slot})`;
      const base = nextAt === null
        ? slot === "default"
          ? "applied: no timer wake until another input starts a turn of self."
          : `applied: cleared wake slot ${slot}.`
        : slot === "default"
          ? `applied: the timer wakes you at ${localStamp(nextAt, deps.timeZone)}, unless another input starts a turn of self first.`
          : `applied${slotLabel}: the timer wakes you at ${localStamp(nextAt, deps.timeZone)}.`;
      const off = deps.everyMinutes() === 0 ? " The owner has turned the timer off, so no timer wake comes." : "";
      return text(`${base}${off}`);
    },
  });
}
