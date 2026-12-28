// Proves turn timing marks give offsets from the VAD end on a fake clock and that a repeated mark or finish is ignored.
import { expect, test } from "bun:test";
import { TurnTimer } from "./turn-timings";

/** A clock the test moves by hand, so every offset below is exact. */
const makeClock = (start: number) => {
  let now = start;
  return {
    clock: { now: () => now },
    set: (ms: number) => {
      now = ms;
    },
  };
};

test("marks with a fake clock give the right offsets from the VAD end", () => {
  const { clock, set } = makeClock(1_000);
  const timer = new TurnTimer(clock.now);
  set(1_900);
  timer.vadEnd();
  set(1_980);
  timer.sttFinal();
  set(2_100);
  timer.firstToken();
  set(2_450);
  timer.firstAudio();

  expect(timer.finish("replied")).toEqual({
    startedAt: 1_000,
    vadEndMs: 1_900,
    sttFinalMs: 80,
    llmFirstTokenMs: 200,
    ttsFirstAudioMs: 550,
    outcome: "replied",
  });
});

test("a second firstToken is ignored: only the first call marks", () => {
  const { clock, set } = makeClock(0);
  const timer = new TurnTimer(clock.now);
  timer.vadEnd();
  set(30);
  timer.firstToken();
  set(500);
  timer.firstToken();
  set(510);
  timer.firstAudio();

  const row = timer.finish("cut");
  expect(row?.llmFirstTokenMs).toBe(30);
  expect(row?.ttsFirstAudioMs).toBe(510);
});

test("finish twice gives undefined the second time", () => {
  const { clock } = makeClock(0);
  const timer = new TurnTimer(clock.now);
  timer.vadEnd();
  expect(timer.finish("replied")).toBeDefined();
  expect(timer.finish("replied")).toBeUndefined();
});

test("finish without vadEnd gives undefined", () => {
  const { clock } = makeClock(0);
  const timer = new TurnTimer(clock.now);
  expect(timer.finish("empty")).toBeUndefined();
});
