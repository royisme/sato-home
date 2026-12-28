// The usage limit parser against the fixture texts; no clock, no provider and no model.
import { expect, test } from "bun:test";
import { FIXTURE_NOW, FIXTURE_ZONE, USAGE_LIMIT_FIXTURES } from "./usage-limit.fixtures";
import { clockTime, parseUsageLimit } from "./usage-limit";

for (const fixture of USAGE_LIMIT_FIXTURES) {
  test(`usage limit: ${fixture.name}`, () => {
    const parsed = parseUsageLimit(fixture.text, FIXTURE_NOW, fixture.zone ?? FIXTURE_ZONE);
    if (fixture.resetAt === undefined) {
      expect(parsed).toBeUndefined();
      return;
    }
    expect(parsed).toEqual({ resetAt: Date.parse(fixture.resetAt) });
  });
}

test("a time later today is today, not tomorrow", () => {
  const noon = Date.parse("2026-11-05T17:00:00Z");
  expect(parseUsageLimit("the limit resets 3pm", noon, FIXTURE_ZONE)).toEqual({
    resetAt: Date.parse("2026-11-05T20:00:00Z"),
  });
});

test("a time already past today is tomorrow", () => {
  const evening = Date.parse("2026-11-05T23:00:00Z");
  expect(parseUsageLimit("the limit resets 1:20am", evening, FIXTURE_ZONE)).toEqual({
    resetAt: Date.parse("2026-11-06T06:20:00Z"),
  });
});

test("a counted wait is counted from now", () => {
  expect(parseUsageLimit("Try again in ~90 minutes", FIXTURE_NOW, FIXTURE_ZONE)).toEqual({
    resetAt: FIXTURE_NOW + 90 * 60_000,
  });
});

test("a bare number is not a time", () => {
  expect(parseUsageLimit("the counter reset 5 times", FIXTURE_NOW, FIXTURE_ZONE)).toBeUndefined();
});

test("a zone this runtime does not know is no wait", () => {
  expect(parseUsageLimit("the limit resets 1am (Mars/Olympus)", FIXTURE_NOW, FIXTURE_ZONE)).toBeUndefined();
});

test("the clock of an instant is the owner's own HH:MM", () => {
  expect(clockTime(Date.parse("2026-11-06T06:20:00Z"), FIXTURE_ZONE)).toBe("01:20");
  expect(clockTime(Date.parse("2026-11-06T00:20:00Z"), FIXTURE_ZONE)).toBe("19:20");
});

test("resets_at wins over resets_in_seconds, so the same text gives the same instant whenever it is read", () => {
  const codex = USAGE_LIMIT_FIXTURES.find((fixture) => fixture.name.startsWith("Codex's 429 body"));
  if (codex === undefined) throw new Error("the Codex fixture is missing");
  const expected = { resetAt: 1795831663 * 1000 };
  expect(parseUsageLimit(codex.text, FIXTURE_NOW, FIXTURE_ZONE)).toEqual(expected);
  expect(parseUsageLimit(codex.text, FIXTURE_NOW + 3 * 86_400_000, FIXTURE_ZONE)).toEqual(expected);
});
