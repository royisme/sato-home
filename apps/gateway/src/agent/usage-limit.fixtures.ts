// The provider texts a usage limit arrives in (s-quota-1). The shapes are the ones the cindy study
// found, unverified for pi and magpie except the rows marked real; a real sample is added here when one appears, and the
// parse follows it. The expected instants are ISO strings the test parses, so every number in
// this file is computed, never guessed.

/** The reference instant of the fixtures: 2026-11-05 19:00Z is 14:00 in Toronto, after the resets. */
export const FIXTURE_NOW = Date.parse("2026-11-05T19:00:00Z");

/** The zone a text without a zone of its own is read in. */
export const FIXTURE_ZONE = "America/Toronto";

export type UsageLimitFixture = {
  /** What the shape is, in words. */
  name: string;
  /** The provider's own text. */
  text: string;
  /** The zone the text names, when it names one; absent: the fixture's own zone. */
  zone?: string;
  /** The instant the parse must return, or absent when the text names no time at all. */
  resetAt?: string;
};

export const USAGE_LIMIT_FIXTURES: readonly UsageLimitFixture[] = [
  {
    name: "the limit resets at a time with minutes",
    text: "Claude usage limit reached. Your usage limit resets 1:20am.",
    resetAt: "2026-11-06T06:20:00Z",
  },
  {
    name: "the limit names its own zone",
    text: "Claude usage limit reached. Your usage limit resets 1am (America/Toronto).",
    resetAt: "2026-11-06T06:00:00Z",
  },
  {
    name: "the limit names another zone",
    text: "Claude usage limit reached. Your usage limit resets 1am (Europe/Berlin).",
    resetAt: "2026-11-06T00:00:00Z",
  },
  {
    name: "the text asks for a time",
    text: "Claude usage limit reached. Please try again at 3pm.",
    resetAt: "2026-11-05T20:00:00Z",
  },
  {
    name: "the text counts the minutes",
    text: "Claude usage limit reached. Try again in ~42 min.",
    resetAt: "2026-11-05T19:42:00Z",
  },
  {
    name: "the text names no time",
    text: "Claude usage limit reached.",
  },
  {
    name: "Codex's 429 body names its reset as an epoch (real, 2026-11-27)",
    text: 'magpie API error (429): {"eligible_promo":null,"limit_window_minutes":300,"message":"Codex: The usage limit has been reached","plan_type":"plus","resets_at":1795831663,"resets_in_seconds":14996,"type":"usage_limit_reached"}',
    resetAt: new Date(1795831663 * 1000).toISOString(),
  },
  {
    name: "an ordinary failure is not a limit",
    text: "pi exited (code 1)",
  },
];
