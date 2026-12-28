// d-tz-1, d-logtime-1: the host takes its time zone from the system (UTC when it reports none), and
// `localIso` writes an instant as that zone's wall time with its offset, so no literal zone is in code.
import { expect, spyOn, test } from "bun:test";
import { localIso, systemTimeZone } from "./time-zone";

test("the system's own zone is what the host uses", () => {
  expect(systemTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test("a system that reports no zone falls back to UTC", () => {
  const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;
  const spy = spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...resolved.call(this), timeZone: "" };
  });
  try {
    expect(systemTimeZone()).toBe("UTC");
  } finally {
    spy.mockRestore();
  }
});

test("a log time is the local wall time with milliseconds and an offset, and names the same instant", () => {
  for (const date of [new Date(2026, 0, 15, 17, 9, 11, 707), new Date(2026, 6, 15, 0, 5, 3, 7)]) {
    const text = localIso(date);
    expect(text).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$/);
    expect(Date.parse(text)).toBe(date.getTime());
    expect(Number(text.slice(11, 13))).toBe(date.getHours());
  }
});
