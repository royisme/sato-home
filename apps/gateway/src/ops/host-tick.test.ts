// Purpose: the host tick runs due jobs, writes tick.json, logs job and tick failures without ending the process, and alarms on repeated failures.
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { noteDate } from "../agent/memory";
import { homeDir } from "../config/store";
import type { NewNotification } from "../reach/notify";
import type { Notification } from "../types";
import { startGatewayLog } from "./log";
import { FakeClock } from "../../test/harness";
import { NOW, QUIET, TWO_HOURS, setup, until } from "../../test/m2-fixture";
import { createNotifier } from "../reach/notify";
import { createReminders } from "../reach/reminders";
import { hostJobsOf, jobAlarmOf } from "./host-jobs";
import { startHostTick } from "./host-tick";

// Purpose: a failed host job does not block due reminders or approval expiry in the same tick.
test("a failed host job still fires the due reminder and expires the approval in the same tick", async () => {
  const tasks = await setup();
  const clock = new FakeClock(new Date(NOW).toISOString());
  const notifier = createNotifier({ database: tasks.db.database, now: () => clock.now(), quiet: QUIET });
  const reminders = createReminders({
    database: tasks.db.database, notifier, now: () => clock.now(), timeZone: QUIET.timeZone,
  });
  const logs: { stage: string; fields?: Record<string, unknown> }[] = [];
  const gone: string[] = [];
  let stop = () => {};
  try {
    const taskId = await tasks.started();
    await tasks.request(taskId);
    const added = await reminders.add("call mom", NOW + TWO_HOURS);
    expect(added.added).toBe(true);
    // Start the timer just before both deadlines, so exactly one tick finds both due.
    await clock.advance(TWO_HOURS - 30_000);
    const jobs = hostJobsOf({
      notifier,
      reminders,
      approvals: tasks.approvals,
      controller: tasks.controller,
      requestGone: (id) => { gone.push(id); },
    });
    jobs.unshift({ name: "failed", run: () => { throw new Error("job broke"); } });
    expect(jobs.map((job) => job.name)).toEqual(["failed", "notifier", "reminders", "approvals"]);
    stop = startHostTick({
      jobs, clock, write: () => {}, onStage: (stage, fields) => { logs.push({ stage, fields }); },
    });
    await clock.advance(29_999);
    expect(tasks.announced).toEqual([]);
    await clock.advance(1);
    await until(() => tasks.announced.length === 2);

    expect(tasks.announced.map((notification) => notification.kind)).toEqual(["reminder", "failed"]);
    expect(tasks.announced[0]?.text).toBe("Reminder: call mom");
    expect(tasks.announced[1]?.text).toBe(
      `Task ${taskId} needs your attention: the approval expired with no answer.`,
    );
    expect(await tasks.db.database.get<{ status: string; answered_at: number }>(
      "SELECT status, answered_at FROM ha_requests WHERE id = ?", "req-1",
    )).toEqual({ status: "expired", answered_at: clock.now() });
    expect(await tasks.taskRow(taskId)).toMatchObject({ state: "needs_attention" });
    expect(gone).toEqual(["req-1"]);
    expect(await reminders.list()).toEqual([]);
    expect(logs).toEqual([{ stage: "job_failed", fields: { job: "failed", message: "job broke" } }]);
  } finally {
    stop();
    await tasks.close();
  }
});

test("an empty job list arms no timer; one job runs every 30 s until stopped", async () => {
  const clock = new FakeClock();
  const timers: number[] = [];
  const countedClock = {
    now: () => clock.now(),
    setTimer: (callback: () => void, ms: number) => {
      timers.push(ms);
      return clock.setTimer(callback, ms);
    },
    clearTimer: (handle: unknown) => clock.clearTimer(handle),
  };
  const empty = hostJobsOf({ controller: {}, requestGone: () => {} });
  const stopEmpty = startHostTick({ jobs: empty, clock: countedClock, write: () => {}, onStage: () => {} });
  expect(empty).toEqual([]);
  expect(timers).toEqual([]);
  stopEmpty();

  const runs: number[] = [];
  const start = clock.now();
  const stop = startHostTick({
    jobs: [{ name: "only", run: (now) => { runs.push(now); } }],
    clock: countedClock, write: () => {}, onStage: () => {},
  });
  expect(timers).toEqual([30_000]);
  await clock.advance(60_000);
  expect(runs).toEqual([start + 30_000, start + 60_000]);
  stop();
  await clock.advance(60_000);
  expect(runs).toHaveLength(2);
});

test("a failed job defaults to one ops stage line in the ndjson mirror", async () => {
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(join(process.cwd(), ".local", "host-tick-"));
  const clock = new FakeClock();
  const log = await startGatewayLog({
    home, pid: process.pid, now: () => new Date(clock.now()), head: async () => undefined, envValues: () => [],
  });
  const printed = spyOn(console, "log").mockImplementation(() => {});
  const stop = startHostTick({
    clock, write: () => {}, jobs: [{ name: "quota", run: () => { throw new Error("quota broke"); } }],
  });
  try {
    await clock.advance(30_000);
    const lines = readFileSync(join(home, "logs", `gateway-${noteDate(new Date(clock.now()))}.ndjson`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual([expect.objectContaining({
      scope: "ops", origin: "host-tick.ts",
      fields: { stage: "job_failed", job: "quota", message: "quota broke" },
    })]);
    expect(printed).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    printed.mockRestore();
    log.exited();
    rmSync(home, { recursive: true, force: true });
  }
});

test("an awaiting run skips an overlapping tick, logs once and resumes on the next tick", async () => {
  const clock = new FakeClock();
  const pending = Promise.withResolvers<void>();
  const logs: string[] = [];
  const writes: string[] = [];
  let runs = 0;
  const stop = startHostTick({
    clock, jobs: [{ name: "slow", run: () => { runs++; return pending.promise; } }],
    onStage: (stage) => { logs.push(stage); }, write: (_file, text) => { writes.push(text); },
  });
  try {
    await clock.advance(60_000);
    expect(runs).toBe(1);
    expect(logs).toEqual(["tick_overrun"]);
    expect(writes).toHaveLength(0);
    pending.resolve();
    await until(() => writes.length === 1);
    await clock.advance(30_000);
    expect(runs).toBe(2);
    expect(writes).toHaveLength(2);
    expect(logs).toEqual(["tick_overrun"]);
  } finally {
    pending.resolve();
    stop();
  }
});

test("each run writes tick.json with job timestamps and consecutive failures reset by success", async () => {
  const clock = new FakeClock();
  const start = clock.now();
  const writes: string[] = [];
  let fail = true;
  const stop = startHostTick({
    clock, onStage: () => {},
    jobs: [
      { name: "flaky", run: () => { if (fail) throw new Error("broken"); } },
      { name: "healthy", run: () => {} },
    ],
    write: (file, text) => { expect(file).toBe(join(homeDir(), "tick.json")); writes.push(text); },
  });
  try {
    await clock.advance(60_000);
    expect(writes.map((text) => JSON.parse(text))).toEqual([1, 2].map((tick) => ({
      at: start + tick * 30_000,
      jobs: {
        flaky: { failedAt: start + tick * 30_000, failures: tick, message: "broken" },
        healthy: { okAt: start + tick * 30_000, failures: 0 },
      },
    })));
    fail = false;
    await clock.advance(30_000);
    expect(JSON.parse(writes[2]!)).toEqual({
      at: clock.now(), jobs: {
        flaky: { okAt: clock.now(), failedAt: start + 60_000, failures: 0 },
        healthy: { okAt: clock.now(), failures: 0 },
      },
    });
    fail = true;
    await clock.advance(30_000);
    expect(JSON.parse(writes[3]!).jobs.flaky).toEqual({
      okAt: start + 90_000, failedAt: clock.now(), failures: 1, message: "broken",
    });
    expect(writes).toHaveLength(4);
  } finally { stop(); }
});

// Purpose: a tick whose write throws does not end the process.
test("a tick whose write throws logs tick_failed and does not end the process", async () => {
  const clock = new FakeClock();
  let runs = 0;
  const stages: [string, Record<string, unknown> | undefined][] = [];
  const writes: string[] = [];
  let first = true;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const stop = startHostTick({
    clock,
    jobs: [{ name: "healthy", run: () => { runs++; } }],
    onStage: (stage, fields) => { stages.push([stage, fields]); },
    write: (_file, text) => {
      if (first) {
        first = false;
        throw new Error("chmod ENOENT");
      }
      writes.push(text);
    },
  });
  try {
    await clock.advance(30_000);
    await until(() => stages.some(([stage]) => stage === "tick_failed"));
    expect(stages).toEqual([["tick_failed", { message: "chmod ENOENT" }]]);
    await clock.advance(30_000);
    await until(() => writes.length === 1);
    expect(runs).toBe(2);
    expect(writes).toHaveLength(1);
    expect(unhandled).toEqual([]);
  } finally {
    stop();
    process.off("unhandledRejection", onUnhandled);
  }
});

test("the tenth failure alarms each job once per local day, even across a successful run", async () => {
  const clock = new FakeClock(new Date(2026, 10, 7, 23, 48).toISOString());
  const alarms: string[][] = [];
  let fail = true;
  const stop = startHostTick({
    clock, onStage: () => {}, write: () => {},
    jobs: ["quota", "routines"].map((name) => ({
      name, run: () => { if (fail) throw new Error(`${name} broke`); },
    })),
    alarm: (job, message) => { alarms.push([job, message]); },
  });
  try {
    await clock.advance(9 * 30_000);
    expect(alarms).toEqual([]);
    await clock.advance(30_000);
    const expected = [["quota", "quota broke"], ["routines", "routines broke"]];
    expect(alarms).toEqual(expected);
    await clock.advance(30_000);
    expect(alarms).toEqual(expected);
    fail = false;
    await clock.advance(30_000);
    fail = true;
    await clock.advance(11 * 30_000);
    expect(alarms).toEqual(expected);
    await clock.advance(30_000);
    expect(alarms).toEqual([...expected, ...expected]);
    await clock.advance(30_000);
    expect(alarms).toEqual([...expected, ...expected]);
  } finally { stop(); }
});

test("jobAlarmOf enqueues an urgent host reminder and announces the returned notification", async () => {
  const enqueued: NewNotification[] = [];
  const announced: Notification[] = [];
  const notification: Notification = { id: "saved", taskId: "host:quota", revision: 0, kind: "reminder", text: "saved" };
  await jobAlarmOf({ enqueue: async (value) => { enqueued.push(value); return notification; } }, {
    announce: (value) => { announced.push(value); },
  })("quota", "quota broke");
  expect(enqueued).toEqual([{
    id: expect.stringMatching(/^n-/), taskId: "host:quota", revision: 0, kind: "reminder", priority: 1,
    text: "Host job quota failed 10 times in a row: quota broke",
  }]);
  expect(announced).toEqual([notification]);
});
