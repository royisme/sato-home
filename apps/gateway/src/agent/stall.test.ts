// s-prog-1: the stall watchdog's limits, with an injected clock and no driver: no tool pending is the
// model's turn (15 minutes), a bash call with a timeout may be silent until the timeout plus a
// minute, any other pending call for 45 minutes; a change in the live record starts the clock over,
// and the limit asks (s-prog-2) once, then the clock starts over. Caller: `bun test`.

import { expect, test } from "bun:test";
import type { PendingTool } from "../executor/types";
import {
  probedTools,
  STALL_MS,
  TOOL_STALL_MS,
  TOOL_TIMEOUT_SLACK_MS,
  stallLimitMs,
  stallWatchdog,
} from "./stall";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const bash = (timeoutS?: number, id = "call-1"): PendingTool => ({
  id,
  kind: "bash",
  startedAt: 0,
  ...(timeoutS === undefined ? {} : { timeoutS }),
});

/** A watchdog on a clock the test moves; `live` is the record the driver would pass. */
const setup = () => {
  const clock = { now: 1_000_000 };
  const watchdog = stallWatchdog(() => clock.now);
  const live = { tools: [] as PendingTool[], moves: 0 };
  return { clock, watchdog, live };
};

test("the limits: 15 minutes with no tool, timeout plus a minute with one, 45 minutes without a timeout", () => {
  expect(stallLimitMs([])).toBe(STALL_MS);
  expect(stallLimitMs([bash(1100)])).toBe(1100 * SECOND + TOOL_TIMEOUT_SLACK_MS);
  expect(stallLimitMs([bash()])).toBe(TOOL_STALL_MS);
  // Parallel calls: the longest limit of the ones still running.
  expect(stallLimitMs([bash(30, "a"), bash(1100, "b")])).toBe(1160 * SECOND);
  expect(stallLimitMs([bash(1100, "a"), bash(undefined, "b")])).toBe(TOOL_STALL_MS);
});

test("no tool pending: silent for 15 minutes asks once, and the clock starts over", () => {
  const { clock, watchdog, live } = setup();
  clock.now += STALL_MS - 1;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += 1;
  expect(watchdog.check(true, live)).toEqual({ kind: "ask", silentMs: STALL_MS });
  // Kept waiting: no second ask until another full limit has passed.
  clock.now += STALL_MS - 1;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += 1;
  expect(watchdog.check(true, live)).toMatchObject({ kind: "ask" });
});

test("a bash call with a timeout of 1100 s may be silent for 1160 s, and not longer", () => {
  const { clock, watchdog, live } = setup();
  live.tools = [bash(1100)];
  live.moves = 1;
  // The call began: that is progress, the clock starts here.
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += STALL_MS + MINUTE;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += 1160 * SECOND - (STALL_MS + MINUTE) - 1;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += 1;
  expect(watchdog.check(true, live)).toMatchObject({ kind: "ask" });
});

test("a pending call with no timeout may be silent for 45 minutes", () => {
  const { clock, watchdog, live } = setup();
  live.tools = [bash()];
  live.moves = 1;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += TOOL_STALL_MS - 1;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += 1;
  expect(watchdog.check(true, live)).toMatchObject({ kind: "ask" });
});

test("the call ended: the limit is 15 minutes again, counted from the end", () => {
  const { clock, watchdog, live } = setup();
  live.tools = [bash()];
  live.moves = 1;
  watchdog.check(true, live);
  clock.now += 40 * MINUTE;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  // The result came: 40 silent minutes were fine for the call, and the model's turn starts at zero.
  live.tools = [];
  live.moves = 2;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += STALL_MS - 1;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += 1;
  expect(watchdog.check(true, live)).toMatchObject({ kind: "ask" });
});

test("new tool output starts the clock over; the same output does not", () => {
  const { clock, watchdog, live } = setup();
  live.tools = [bash(1100)];
  live.moves = 1;
  watchdog.check(true, live);
  // A line every 15 minutes, for an hour: never silent for the 1160 s.
  for (let line = 0; line < 4; line += 1) {
    clock.now += 15 * MINUTE;
    live.moves += 1;
    expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  }
  // No new output now: the limit counts from the last line.
  clock.now += 1160 * SECOND - 1;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += 1;
  expect(watchdog.check(true, live)).toMatchObject({ kind: "ask" });
});

test("progress starts the clock over", () => {
  const { clock, watchdog, live } = setup();
  clock.now += STALL_MS - 1;
  watchdog.progress();
  clock.now += STALL_MS - 1;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += 1;
  expect(watchdog.check(true, live)).toMatchObject({ kind: "ask" });
});

test("the clock runs only while the task is running", () => {
  const { clock, watchdog, live } = setup();
  clock.now += 10 * MINUTE;
  expect(watchdog.check(false, live)).toEqual({ kind: "none" });
  // An hour parked on the owner does not count; the clock starts over when it is looked at.
  clock.now += 60 * MINUTE;
  expect(watchdog.check(false, live)).toEqual({ kind: "none" });
  clock.now += STALL_MS - 1;
  expect(watchdog.check(true, live)).toEqual({ kind: "none" });
  clock.now += 1;
  expect(watchdog.check(true, live)).toMatchObject({ kind: "ask" });
});

test("an executor with no live record keeps the 15 minute limit", () => {
  const { clock, watchdog } = setup();
  clock.now += STALL_MS;
  expect(watchdog.check(true)).toMatchObject({ kind: "ask" });
});

test("k-execstream-1: the probe's open call becomes one running tool; no open call, none", () => {
  expect(probedTools(undefined)).toEqual([]);
  expect(probedTools({ toolUseId: "toolu_1", tool: "Bash", startedAt: 5, elapsedMs: 10 })).toEqual([
    { id: "toolu_1", kind: "Bash", startedAt: 5 },
  ]);
});
