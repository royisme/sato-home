// Quiet hours: nothing is spoken between `start` and `end`, and the clocks of architecture sections
// 8 and 9 start when they end. Callers: `agent/approvals.ts` for the approval deadline;
// `reach/notify.ts` for `queued_quiet`; `reach/contact.ts` (r-b) for its retries and the 8:00 release;
// `run.ts` for `sendsAtNight` (s-quiet-1, s-night-2), the one result that still goes to the phone at
// night.

import type { Notification, StartedVia } from "../types";

/** The config's quiet hours; `start` and `end` are "HH:MM" in `timeZone`. */
export type QuietHours = { start: string; end: string; timeZone: string };

/** A wall-clock reading in a zone; there is no offset here on purpose. */
type Wall = { year: number; month: number; day: number; hour: number; minute: number };

const minutesOfDay = (hourMinute: string): number => {
  const [hours, minutes] = hourMinute.split(":").map(Number);
  return hours * 60 + minutes;
};

const wallClock = (epochMs: number, timeZone: string): Wall => {
  const fields = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(new Date(epochMs))
      .map((part) => [part.type, part.value]),
  );
  return {
    year: Number(fields.year),
    month: Number(fields.month),
    day: Number(fields.day),
    hour: Number(fields.hour),
    minute: Number(fields.minute),
  };
};

/** How far the zone's wall clock is from UTC at that instant: local noon in Toronto gives -5 h. */
const offsetMs = (epochMs: number, timeZone: string): number => {
  const wall = wallClock(epochMs, timeZone);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute) - epochMs;
};

/** The instant a wall-clock reading names; a second pass settles the offset across a DST change. */
const instantOf = (wall: Wall, timeZone: string): number => {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  return guess - offsetMs(guess - offsetMs(guess, timeZone), timeZone);
};

const nextDay = (wall: Wall): Wall => {
  const next = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: 0, minute: 0 };
};

/** The local calendar day `atMs` falls in: its "YYYY-MM-DD", plus the instants its local
 * midnight and the next day's begin at. A DST day is 23 or 25 hours long (s-ui-a: the Today
 * sheet's window; the page formats times in the owner's day, not the browser's). */
export function localDay(
  atMs: number,
  timeZone: string,
): { day: string; startMs: number; endMs: number } {
  const wall = wallClock(atMs, timeZone);
  const midnight = { year: wall.year, month: wall.month, day: wall.day, hour: 0, minute: 0 };
  const two = (value: number) => String(value).padStart(2, "0");
  return {
    day: `${String(wall.year).padStart(4, "0")}-${two(wall.month)}-${two(wall.day)}`,
    startMs: instantOf(midnight, timeZone),
    endMs: instantOf(nextDay(midnight), timeZone),
  };
}

/** Whether `atMs` falls in the quiet window; a window that wraps past midnight has two halves. */
export function isQuiet(atMs: number, quiet: QuietHours): boolean {
  const start = minutesOfDay(quiet.start);
  const end = minutesOfDay(quiet.end);
  const at = wallClock(atMs, quiet.timeZone);
  const minute = at.hour * 60 + at.minute;
  return start > end ? minute >= start || minute < end : minute >= start && minute < end;
}

/**
 * When the quiet window `atMs` sits in ends: 8:00 the same morning, or the next morning for the
 * evening part of a night window. `undefined` outside quiet hours.
 */
export function quietEnd(atMs: number, quiet: QuietHours): number | undefined {
  if (!isQuiet(atMs, quiet)) return undefined;
  const start = minutesOfDay(quiet.start);
  const end = minutesOfDay(quiet.end);
  const at = wallClock(atMs, quiet.timeZone);
  const minute = at.hour * 60 + at.minute;
  // Asked in the evening part of a night window, the window ends tomorrow; otherwise today.
  const day = start > end && minute >= start ? nextDay(at) : at;
  return instantOf({ ...day, hour: Math.floor(end / 60), minute: end % 60 }, quiet.timeZone);
}

/**
 * When something asked at `createdAtMs` expires: `ttlMs` after the end of the quiet hours it was
 * asked in. An approval asked at 23:10 expires at 10:00 at the earliest, one asked at 14:00 at
 * 16:00 (architecture 8; a 2 h ttl).
 */
export function expiryAt(createdAtMs: number, ttlMs: number, quiet: QuietHours): number {
  return (quietEnd(createdAtMs, quiet) ?? createdAtMs) + ttlMs;
}

/**
 * How recent the owner's own message must be for a result to reach the phone at night
 * (s-quiet-1): half an hour. A task the owner started themselves needs no window (s-night-2).
 */
export const NIGHT_SEND_WINDOW_MS = 30 * 60 * 1000;

/** The channels the owner's own hands start a task on: its result is worth a text at night. */
const OWNER_STARTED: readonly StartedVia[] = ["voice", "telegram"];

/**
 * Whether a notification goes to the phone at once, even inside the quiet hours: it is not a
 * reminder, and either the owner started the task themselves — by voice or on Telegram, whatever
 * its age (s-night-2) — or the owner wrote a moment ago (s-quiet-1). Nothing is spoken; the row
 * keeps its place in the night queue.
 */
export function sendsAtNight(
  at: number,
  quiet: QuietHours,
  facts: { kind: Notification["kind"]; startedVia?: StartedVia; lastOwnerInputAt?: number },
): boolean {
  if (!isQuiet(at, quiet)) return false;
  if (facts.kind === "reminder") return false;
  const ownerStarted = facts.startedVia !== undefined && OWNER_STARTED.includes(facts.startedVia);
  const askedRecently =
    facts.lastOwnerInputAt !== undefined && at - facts.lastOwnerInputAt <= NIGHT_SEND_WINDOW_MS;
  return ownerStarted || askedRecently;
}
