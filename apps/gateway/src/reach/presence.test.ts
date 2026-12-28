// Presence from the four phase-1 signals (architecture 9): the page, its audio, the Mac's idle time
// and recent speech. Caller: `bun test`. The idle reader and the clock are fakes.

import { expect, test } from "bun:test";
import { createPresence } from "./presence";

const BASE = 1_700_000_000_000;

/** The presence over a fake clock and a fake `ioreg`; `speak` is a speech start that many ms ago. */
const setup = (idleSeconds: number | null = 10, idleLimitSeconds?: number) => {
  let at = BASE;
  // `null` stands for an idle time that cannot be read.
  let idle = idleSeconds ?? undefined;
  const presence = createPresence({
    now: () => at,
    idleSeconds: () => idle,
    ...(idleLimitSeconds === undefined ? {} : { idleLimitSeconds }),
  });
  return {
    presence,
    page(visible = true, audioContextState = "running") {
      presence.onClientState({ visible, audioContextState, aec: {} });
    },
    speak(msAgo: number) {
      presence.onSpeech(at - msAgo);
    },
    advance(ms: number) {
      at += ms;
    },
    setIdle(seconds: number | undefined) {
      idle = seconds;
    },
  };
};

test("a visible page with running audio and a Mac in use is present", () => {
  const s = setup();
  s.page();
  expect(s.presence.reading()).toEqual({
    pageVisible: true,
    audioRunning: true,
    macIdleSeconds: 10,
    recentSpeech: false,
    present: true,
    speaking: false,
  });
});

test("a hidden page is never present, however recently the owner spoke", () => {
  const s = setup(0);
  s.page(false);
  s.speak(1_000);
  const reading = s.presence.reading();
  expect(reading.pageVisible).toBe(false);
  expect(reading.recentSpeech).toBe(true);
  expect(reading.present).toBe(false);
});

test("a suspended audio context is not presence", () => {
  const s = setup(0);
  s.page(true, "suspended");
  expect(s.presence.reading().present).toBe(false);
  s.page(true, "running");
  expect(s.presence.reading().present).toBe(true);
});

test("an idle Mac is away, unless a voice spoke in the last two minutes", () => {
  const s = setup(400);
  s.page();
  expect(s.presence.reading().present).toBe(false);
  s.speak(60_000);
  expect(s.presence.reading()).toMatchObject({ present: true, recentSpeech: true, speaking: false });
});

test("speech two minutes old still counts as present, one second older does not", () => {
  const s = setup(400);
  s.page();
  s.speak(120_000);
  expect(s.presence.reading().recentSpeech).toBe(true);
  expect(s.presence.reading().present).toBe(true);
  s.speak(121_000);
  expect(s.presence.reading().recentSpeech).toBe(false);
  expect(s.presence.reading().present).toBe(false);
});

test("the owner is speaking for three seconds after a speech start", () => {
  const s = setup(0);
  s.page();
  s.speak(2_000);
  expect(s.presence.reading().speaking).toBe(true);
  s.advance(1_001);
  expect(s.presence.reading()).toMatchObject({ speaking: false, recentSpeech: true, present: true });
});

test("the idle limit is five minutes and excludes the limit itself", () => {
  const s = setup(299);
  s.page();
  expect(s.presence.reading().present).toBe(true);
  s.setIdle(300);
  expect(s.presence.reading().present).toBe(false);
});

test("an injected idle limit replaces the five minutes", () => {
  const s = setup(9, 10);
  s.page();
  expect(s.presence.reading().present).toBe(true);
  s.setIdle(10);
  expect(s.presence.reading().present).toBe(false);
});

test("an idle time that cannot be read is not an idle owner, but speech still is", () => {
  const s = setup(null);
  s.page();
  expect(s.presence.reading()).toMatchObject({ macIdleSeconds: undefined, present: false });
  s.speak(30_000);
  expect(s.presence.reading().present).toBe(true);
});

test("a fresh reading with no client state yet is not present", () => {
  const s = setup(0);
  expect(s.presence.reading()).toMatchObject({ pageVisible: false, audioRunning: false, present: false });
});

test("the owner's own message is recorded, and speech is an owner input too (s-quiet-1)", () => {
  const s = setup(0);
  expect(s.presence.lastOwnerInputAt()).toBeUndefined();
  s.presence.onOwnerInput(BASE + 1_000);
  expect(s.presence.lastOwnerInputAt()).toBe(BASE + 1_000);
  // A later speech is a later owner input.
  s.speak(500);
  expect(s.presence.lastOwnerInputAt()).toBe(BASE - 500);
});
