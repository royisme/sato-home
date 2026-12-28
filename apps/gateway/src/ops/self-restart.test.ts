// The gateway's self-update (s-self-1): the checkout's HEAD is watched, and a moved HEAD in an
// idle gateway leaves with a non-zero code so launchd starts the new build. Git, the clock and the
// phone are seams here: no test reaches a repository, a timer or launchd.

import { expect, test } from "bun:test";
import { startSelfRestart } from "./self-restart";

/** A fake clock: the test fires the timer, the wall clock never moves. */
const fakeClock = () => {
  let tick: (() => void) | undefined;
  return {
    clock: {
      now: () => 0,
      setTimer: (callback: () => void) => { tick = callback; return callback; },
      clearTimer: () => { tick = undefined; },
    },
    /** Fire the timer and let the check settle. */
    fire: async () => {
      // The watcher reads the HEAD before it arms the timer, so the start settles first.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const run = tick;
      tick = undefined;
      run?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    },
  };
};

/** The watcher with everything fake: the heads it reads, the idle answer and what it did. */
const watcher = (deps: {
  heads: string[];
  idle?: boolean;
  starts?: number[];
  language?: "en" | "zh";
}) => {
  const clock = fakeClock();
  const exits: string[] = [];
  const told: string[] = [];
  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  let index = 0;
  startSelfRestart({
    head: async () => deps.heads[Math.min(index++, deps.heads.length - 1)],
    idle: async () => deps.idle ?? true,
    starts: () => deps.starts ?? [1],
    tell: async (_cause, text) => { told.push(text); },
    exit: (reason) => { exits.push(reason); },
    language: () => deps.language ?? "en",
    onStage: (stage, fields) => { stages.push({ stage, fields }); },
    clock: clock.clock,
  });
  return { clock, exits, told, stages };
};

test("a moved HEAD in an idle gateway leaves with the self-restart reason, and the stage line names both commits", async () => {
  const w = watcher({ heads: ["aaa", "bbb"] });
  await w.clock.fire();
  expect(w.exits).toEqual(["self restart to bbb"]);
  expect(w.stages).toContainEqual({ stage: "self_restart", fields: { from: "aaa", to: "bbb" } });
});

test("a HEAD that did not move says nothing, and a busy gateway keeps running", async () => {
  const still = watcher({ heads: ["aaa", "aaa"] });
  await still.clock.fire();
  expect(still.exits).toEqual([]);

  const busy = watcher({ heads: ["aaa", "bbb"], idle: false });
  await busy.clock.fire();
  expect(busy.exits).toEqual([]);
  expect(busy.stages.some((stage) => stage.stage === "self_restart")).toBe(false);
});

test("three starts in ten minutes stop the self-restart, and the owner hears about it once", async () => {
  const w = watcher({ heads: ["aaa", "bbb"], starts: [1, 2, 3] });
  await w.clock.fire();
  await w.clock.fire();
  expect(w.exits).toEqual([]);
  expect(w.told).toEqual([
    "⚠ The gateway started 3 times in 10 minutes, so it stopped updating itself.",
  ]);
});

test("a checkout that git cannot read is not watched at all", async () => {
  const clock = fakeClock();
  const stages: string[] = [];
  startSelfRestart({
    head: async () => undefined,
    idle: async () => true,
    starts: () => [1],
    tell: async () => {},
    exit: () => { throw new Error("must not exit"); },
    language: () => "en",
    onStage: (stage) => { stages.push(stage); },
    clock: clock.clock,
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await clock.fire();
  expect(stages).toEqual(["self_restart_head_unknown"]);
});
