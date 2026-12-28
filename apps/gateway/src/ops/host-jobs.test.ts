// The host jobs' order and the routines job (k-self-1): the start job comes before the wake, and each
// due routine is one input row of `self` that the job announces, once per occurrence.
import { expect, test } from "bun:test";
import { openDb } from "../db/open";
import { FakeClock } from "../../test/harness";
import { createNotifier } from "../reach/notify";
import { createRoutines } from "../reach/routines";
import type { Notification } from "../types";
import { createHostJobs, hostJobsOf } from "./host-jobs";

// Purpose: the host tick lists the start job before wake, dream, idle and friction in order when wired.
test("the host tick lists start, wake, dream, idle and friction in that order when wired", async () => {
  const db = await openDb(":memory:");
  try {
    const services = createHostJobs({ database: db.database, controller: {}, onStage: () => {} });
    const jobs = hostJobsOf({ ...services, controller: {}, requestGone: () => {},
      idle: { name: "idle", run: async () => {} },
      friction: { name: "friction", run: async () => {} },
      dream: { name: "dream", run: async () => {} }, wake: { name: "wake", run: async () => {} },
      start: { name: "start", run: async () => {} },
    });
    expect(jobs.map((job) => job.name)).toEqual(["start", "wake", "dream", "idle", "friction"]);
  } finally {
    await db.close();
  }
});

// Purpose: the routines job announces one self_input row per due occurrence, and nothing on the next tick.
test("the routines job announces one self input row per occurrence", async () => {
  const db = await openDb(":memory:");
  try {
    const quiet = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
    const clock = new FakeClock("2026-11-05T19:00:00Z");
    const notifier = createNotifier({ database: db.database, now: () => clock.now(), quiet });
    const routines = createRoutines({
      database: db.database, notifier, now: () => clock.now(), timeZone: quiet.timeZone, onStage: () => {},
    });
    const added = await routines.add({ text: "Say good morning.", title: "早安", repeat: "daily", time: "14:00" });
    if (!added.added) throw new Error(added.reason);
    const kept = added.routine;
    await clock.advance(24 * 60 * 60_000);
    const announced: Notification[] = [];
    const jobs = hostJobsOf({
      routines,
      controller: { announce: (n: Notification) => { announced.push(n); } },
      requestGone: () => {},
    });
    expect(jobs.map((job) => job.name)).toEqual(["routines"]);
    await jobs[0]!.run(clock.now());
    expect(announced.map((row) => [row.taskId, row.kind, row.via])).toEqual([[
      `routine:${kept.id}:0:${kept.dueAt}`, "self_input", "routine",
    ]]);
    // The occurrence was claimed with the row: the next tick announces nothing.
    await jobs[0]!.run(clock.now());
    expect(announced).toHaveLength(1);
  } finally {
    await db.close();
  }
});
