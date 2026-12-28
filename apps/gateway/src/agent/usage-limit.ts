// The usage limit of a provider (s-quota-1): the provider's own error text names when
// the limit resets, and this module turns that text into the instant the host waits for. It is
// pure — no clock read, no model, no provider call — so the model never states the time and the
// same text always gives the same instant.
//
// The clock shapes are the ones the cindy study found; the epoch shape is Codex's real 429 body
// through magpie (d-codexlimit-1); a real sample
// is added to `usage-limit.fixtures.ts` when one appears. A text that names no time does not
// parse, and a task whose error text does not parse never waits.

/** What a usage limit names: the instant it resets, in epoch milliseconds. */
export type UsageLimit = { resetAt: number };

/** "resets 1:20am", "resets 1am (America/Toronto)": the limit's own reset time. */
const RESETS = /\bresets?\s+(?:at\s+)?(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?\s*m\.?)?)\s*(?:\(([^)]+)\))?/i;
/** "try again at 3pm": the same limit in the other words. */
const TRY_AT = /\btry again at\s+(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?\s*m\.?)?)\s*(?:\(([^)]+)\))?/i;
/** "Try again in ~42 min": the wait is counted from now, not from a wall clock. */
const TRY_IN = /\btry again in\s*~?\s*(\d+)\s*(?:min|mins|minutes?)\b/i;
/** `"resets_at":1795831663`: the provider names the reset as an epoch in seconds (Codex's 429 body). */
const RESETS_AT = /"resets_at"\s*:\s*(\d+)/;

/** A clock time: the hour, the minute and whether the text said "am" or "pm". */
type ClockTime = { hour: number; minute: number };

/**
 * The clock a text names. A time needs a meridiem or minutes: a bare number is not a time, so
 * "the counter reset 5 times" never becomes a wait.
 */
const clockOf = (text: string): ClockTime | undefined => {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s*m\.?)?$/i.exec(text.trim());
  if (match === null) return undefined;
  const hour = Number(match[1]);
  const minute = match[2] === undefined ? 0 : Number(match[2]);
  if (hour > 23 || minute > 59) return undefined;
  const mark = match[3]?.toLowerCase();
  if (mark === undefined && match[2] === undefined) return undefined;
  const on24 = mark === "a" ? (hour === 12 ? 0 : hour) : mark === "p" ? (hour === 12 ? 12 : hour + 12) : hour;
  if (on24 > 23) return undefined;
  return { hour: on24, minute };
};

/** The wall-clock parts of an instant in a zone: the year, month, day, hour and minute. */
type ClockParts = { year: number; month: number; day: number; hour: number; minute: number };

/** The formatter of a zone, or undefined when this runtime does not know the zone. */
const formatterOf = (timeZone: string): Intl.DateTimeFormat | undefined => {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    // A zone this runtime does not know: no wait, no guess.
    return undefined;
  }
};

/** The wall clock of an instant, as the zone reads it. */
const partsOf = (epoch: number, formatter: Intl.DateTimeFormat): ClockParts => {
  const parts = formatter.formatToParts(new Date(epoch));
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
  };
};

/** The zone's offset at an instant: its wall clock, minus the instant itself. */
const offsetOf = (epoch: number, formatter: Intl.DateTimeFormat): number => {
  const parts = partsOf(epoch, formatter);
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
  return wall - Math.floor(epoch / 1000) * 1000;
};

/** The instant of a wall clock in a zone; the offset is read twice, so a DST edge lands right. */
const instantOf = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  formatter: Intl.DateTimeFormat,
): number => {
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0);
  const first = wall - offsetOf(wall, formatter);
  return wall - offsetOf(first, formatter);
};

/** The next time the clock reads H:MM in the zone: today while it is ahead, tomorrow otherwise. */
const nextClock = (
  hour: number,
  minute: number,
  now: number,
  formatter: Intl.DateTimeFormat,
): number => {
  const today = partsOf(now, formatter);
  const at = instantOf(today.year, today.month, today.day, hour, minute, formatter);
  if (at >= now) return at;
  // Tomorrow is the next calendar day, not the next 24 hours: a DST day is 23 or 25 hours long.
  const tomorrow = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  return instantOf(
    tomorrow.getUTCFullYear(),
    tomorrow.getUTCMonth() + 1,
    tomorrow.getUTCDate(),
    hour,
    minute,
    formatter,
  );
};

/**
 * The usage limit a provider's error text names: the instant it resets, or undefined when the
 * text names no time. `now` is the instant the text was read at; `timeZone` is the zone a text
 * without a zone of its own is read in (the owner's own).
 */
export function parseUsageLimit(text: string, now: number, timeZone: string): UsageLimit | undefined {
  const epoch = RESETS_AT.exec(text);
  if (epoch !== null) return { resetAt: Number(epoch[1]) * 1000 };
  const counted = TRY_IN.exec(text);
  if (counted !== null) return { resetAt: now + Number(counted[1]) * 60_000 };
  for (const shape of [RESETS.exec(text), TRY_AT.exec(text)]) {
    if (shape === null) continue;
    const time = clockOf(shape[1]);
    if (time === undefined) continue;
    const formatter = formatterOf(shape[2] ?? timeZone);
    if (formatter === undefined) continue;
    return { resetAt: nextClock(time.hour, time.minute, now, formatter) };
  }
  return undefined;
}

/** The time of an instant in the owner's zone, as "HH:MM". */
export function clockTime(epoch: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(epoch));
}
