// `expiryAt` (the approval clock starts at the end of quiet hours, architecture 8), `isQuiet` and
// `quietEnd` (the night queue, `reach/notify.ts`). Fixed instants in America/Toronto, including both
// DST change days of 2026.

import { expect, test } from "bun:test";
import { expiryAt, isQuiet, localDay, quietEnd, sendsAtNight, type QuietHours } from "./quiet";

const TORONTO: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const TTL = 2 * 60 * 60 * 1000;

/** The expiry as an ISO instant, so a test reads as the wall clock the owner sees. */
const expiry = (askedAt: string, quiet: QuietHours = TORONTO, ttlMs = TTL) =>
  new Date(expiryAt(Date.parse(askedAt), ttlMs, quiet)).toISOString();

test("outside quiet hours the ttl runs from the request: 14:00 asks expire at 16:00", () => {
  // 14:00 EST.
  expect(expiry("2026-11-05T19:00:00Z")).toBe("2026-11-05T21:00:00.000Z");
  // 22:59:59 EST, the last second before quiet hours.
  expect(expiry("2026-11-06T03:59:59Z")).toBe("2026-11-06T05:59:59.000Z");
});

test("a night request waits for the end of quiet hours: 23:10 asks expire at 10:00", () => {
  // 23:10 EST on 2026-11-05; quiet hours end at 08:00 the next morning.
  expect(expiry("2026-11-06T04:10:00Z")).toBe("2026-11-06T15:00:00.000Z");
});

test("a request at the edge of the window expires with the window, not before it", () => {
  // 07:59 and 08:00 EST both expire at 10:00: the same clock, continuous across the boundary.
  expect(expiry("2026-11-06T12:59:00Z")).toBe("2026-11-06T15:00:00.000Z");
  expect(expiry("2026-11-06T13:00:00Z")).toBe("2026-11-06T15:00:00.000Z");
  // 23:00 EST exactly is inside the window; 22:59 is not.
  expect(expiry("2026-11-06T04:00:00Z")).toBe("2026-11-06T15:00:00.000Z");
});

test("a ttl of nothing expires at the end of quiet hours", () => {
  expect(expiry("2026-11-06T04:10:00Z", TORONTO, 0)).toBe("2026-11-06T13:00:00.000Z");
});

test("spring forward: the request at 01:00 EST expires at 10:00 EDT", () => {
  // 2026-03-08 02:00 EST becomes 03:00 EDT; the window ends at 08:00 EDT (12:00Z).
  expect(expiry("2026-03-08T06:00:00Z")).toBe("2026-03-08T14:00:00.000Z");
  // The evening of the same day: quiet hours end on the 9th at 08:00 EDT.
  expect(expiry("2026-03-09T03:30:00Z")).toBe("2026-03-09T14:00:00.000Z");
});

test("fall back: 01:30 names two instants and both expire at 10:00 EST", () => {
  // 2026-11-01 01:30 happens twice; the window ends at 08:00 EST (13:00Z) either way.
  expect(expiry("2026-11-01T05:30:00Z")).toBe("2026-11-01T15:00:00.000Z");
  expect(expiry("2026-11-01T06:30:00Z")).toBe("2026-11-01T15:00:00.000Z");
  // The evening after the change: quiet hours end on the 2nd at 08:00 EST.
  expect(expiry("2026-11-02T04:30:00Z")).toBe("2026-11-02T15:00:00.000Z");
});

test("a window that does not wrap midnight ends on the same day", () => {
  const noonQuiet: QuietHours = { start: "12:00", end: "13:00", timeZone: "America/Toronto" };
  // 12:30 EST, inside; the window ends at 13:00 EST (18:00Z).
  expect(expiry("2026-11-05T17:30:00Z", noonQuiet, 0)).toBe("2026-11-05T18:00:00.000Z");
  // 13:00 EST, outside.
  expect(expiry("2026-11-05T18:00:00Z", noonQuiet, 0)).toBe("2026-11-05T18:00:00.000Z");
});

test("localDay: the DST end day runs from 00:00 EDT to the next day's 00:00 EST, 25 h", () => {
  // 16:00Z on 2026-11-01 is 11:00 EST, after the fall-back; the day's midnight was EDT.
  const day = localDay(Date.parse("2026-11-01T16:00:00Z"), "America/Toronto");
  expect(day.day).toBe("2026-11-01");
  expect(day.startMs).toBe(Date.UTC(2026, 10, 1, 4));
  expect(day.endMs).toBe(Date.UTC(2026, 10, 2, 5));
  expect(day.endMs - day.startMs).toBe(25 * 60 * 60 * 1000);
});

test("localDay: a normal day is 24 h and named by its own wall clock", () => {
  const day = localDay(Date.parse("2026-11-05T16:00:00Z"), "America/Toronto");
  expect(day.day).toBe("2026-11-05");
  expect(day.startMs).toBe(Date.UTC(2026, 10, 5, 5));
  expect(day.endMs - day.startMs).toBe(24 * 60 * 60 * 1000);
});

/** The end of the window `at` sits in, as an ISO instant; `undefined` outside quiet hours. */
const end = (at: string, quiet: QuietHours = TORONTO) => {
  const instant = quietEnd(Date.parse(at), quiet);
  return instant === undefined ? undefined : new Date(instant).toISOString();
};

test("isQuiet holds from 23:00 to 08:00 and not one second outside it", () => {
  expect(isQuiet(Date.parse("2026-11-05T19:00:00Z"), TORONTO)).toBe(false); // 14:00 EST
  expect(isQuiet(Date.parse("2026-11-06T03:59:59Z"), TORONTO)).toBe(false); // 22:59:59 EST
  expect(isQuiet(Date.parse("2026-11-06T04:00:00Z"), TORONTO)).toBe(true); // 23:00 EST
  expect(isQuiet(Date.parse("2026-11-06T12:59:59Z"), TORONTO)).toBe(true); // 07:59:59 EST
  expect(isQuiet(Date.parse("2026-11-06T13:00:00Z"), TORONTO)).toBe(false); // 08:00 EST
});

test("quietEnd is the 08:00 that ends the window, undefined outside it", () => {
  expect(end("2026-11-05T19:00:00Z")).toBeUndefined();
  expect(end("2026-11-06T04:00:00Z")).toBe("2026-11-06T13:00:00.000Z");
  expect(end("2026-11-06T03:59:59Z")).toBeUndefined();
  expect(end("2026-11-06T12:59:59Z")).toBe("2026-11-06T13:00:00.000Z");
});

test("spring forward: a window asked in before the jump still ends at 08:00 EDT", () => {
  // 01:00 EST on 2026-03-08; the clock jumps at 02:00 and quiet hours end at 08:00 EDT (12:00Z).
  expect(end("2026-03-08T06:00:00Z")).toBe("2026-03-08T12:00:00.000Z");
  // 03:00 EDT, the hour the clock jumped to, is still inside the window.
  expect(isQuiet(Date.parse("2026-03-08T07:00:00Z"), TORONTO)).toBe(true);
  expect(end("2026-03-08T07:00:00Z")).toBe("2026-03-08T12:00:00.000Z");
  // 08:00 EDT, the end itself.
  expect(end("2026-03-08T12:00:00Z")).toBeUndefined();
});

test("fall back: both 01:30 readings end the window at 08:00 EST", () => {
  expect(isQuiet(Date.parse("2026-11-01T05:30:00Z"), TORONTO)).toBe(true); // 01:30 EDT
  expect(end("2026-11-01T05:30:00Z")).toBe("2026-11-01T13:00:00.000Z");
  expect(isQuiet(Date.parse("2026-11-01T06:30:00Z"), TORONTO)).toBe(true); // 01:30 EST
  expect(end("2026-11-01T06:30:00Z")).toBe("2026-11-01T13:00:00.000Z");
  expect(end("2026-11-01T13:00:00Z")).toBeUndefined(); // 08:00 EST
  // 23:59:59 EDT on Halloween: the evening part ends the next morning at 08:00 EST.
  expect(end("2026-11-01T03:59:59Z")).toBe("2026-11-01T13:00:00.000Z");
});

test("a window that does not wrap midnight ends on the same day", () => {
  const noonQuiet: QuietHours = { start: "12:00", end: "13:00", timeZone: "America/Toronto" };
  expect(isQuiet(Date.parse("2026-11-05T17:30:00Z"), noonQuiet)).toBe(true); // 12:30 EST
  expect(end("2026-11-05T17:30:00Z", noonQuiet)).toBe("2026-11-05T18:00:00.000Z");
  expect(end("2026-11-05T18:00:00Z", noonQuiet)).toBeUndefined(); // 13:00 EST
});

// ---- s-quiet-1 and s-night-2: the night rule ----

/** 23:59 EST, the moment of the s-quiet-1 incident. */
const NIGHT = Date.parse("2026-11-06T04:59:00Z");
/** 01:00 EST the next morning: a task started at 23:00 reports here (s-night-2). */
const ONE = Date.parse("2026-11-06T06:00:00Z");
const MINUTE = 60 * 1000;

test("at night a result of a task the owner started on Telegram goes to the phone, however old", () => {
  expect(sendsAtNight(ONE, TORONTO, { kind: "failed", startedVia: "telegram" })).toBe(true);
  expect(
    sendsAtNight(ONE, TORONTO, {
      kind: "completed",
      startedVia: "telegram",
      lastOwnerInputAt: ONE - 3 * 60 * MINUTE,
    }),
  ).toBe(true);
});

test("a task the owner started by voice follows Telegram's rule", () => {
  expect(sendsAtNight(ONE, TORONTO, { kind: "completed", startedVia: "voice" })).toBe(true);
});

test("at night a result of a task the host started waits for the morning", () => {
  expect(sendsAtNight(ONE, TORONTO, { kind: "failed", startedVia: "scheduler" })).toBe(false);
  expect(sendsAtNight(ONE, TORONTO, { kind: "failed", startedVia: "reminder" })).toBe(false);
});

// Purpose: a wake-started task gets the same night rule as a routine-started one (k-wake-1).
test("at night a result of a task a wake turn started waits for the morning", () => {
  expect(sendsAtNight(ONE, TORONTO, { kind: "failed", startedVia: "wake" })).toBe(false);
});

test("at night a result goes to the phone when the owner wrote a moment ago", () => {
  expect(
    sendsAtNight(NIGHT, TORONTO, { kind: "completed", lastOwnerInputAt: NIGHT - 5 * MINUTE }),
  ).toBe(true);
});

test("at night a result of an old task with no owner input waits for the morning", () => {
  expect(sendsAtNight(NIGHT, TORONTO, { kind: "failed" })).toBe(false);
  expect(
    sendsAtNight(NIGHT, TORONTO, {
      kind: "failed",
      lastOwnerInputAt: NIGHT - 45 * MINUTE,
    }),
  ).toBe(false);
});

test("a reminder never goes to the phone at night", () => {
  expect(sendsAtNight(NIGHT, TORONTO, { kind: "reminder", startedVia: "telegram" })).toBe(false);
  expect(
    sendsAtNight(NIGHT, TORONTO, {
      kind: "reminder",
      lastOwnerInputAt: NIGHT - MINUTE,
    }),
  ).toBe(false);
});

test("in the daytime nothing is sent at night at all", () => {
  const afternoon = Date.parse("2026-11-05T19:00:00Z");
  expect(sendsAtNight(afternoon, TORONTO, { kind: "failed", startedVia: "telegram" })).toBe(false);
  expect(
    sendsAtNight(afternoon, TORONTO, {
      kind: "completed",
      startedVia: "voice",
      lastOwnerInputAt: afternoon - MINUTE,
    }),
  ).toBe(false);
});
