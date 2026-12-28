// Proves the watchdog exits non-zero after three failed rounds, resets only on ok and arms and disarms its startup deadline.
import { expect, test } from "bun:test";
import { FakeClock } from "../../test/harness";
import { WEDGED } from "./exit-codes";
import type { HealthStatus } from "./health";
import { startStartupWatchdog, startWatchdog } from "./watchdog";

test("watchdog exits non-zero on the third failed round at 30-second ticks", async () => {
  const clock = new FakeClock();
  let rounds = 0;
  const exits: { names: string[]; code: number }[] = [];
  const logs: unknown[] = [];
  const stop = startWatchdog({
    clock,
    probe: async () => { rounds++; return [{ name: "sqlite", status: "failed" }, { name: "executor", status: "ok" }]; },
    exit: (names, code) => { exits.push({ names, code }); },
    onStage: (stage, fields) => { logs.push({ stage, fields }); },
  });
  await clock.advance(29_999);
  expect(rounds).toBe(0);
  await clock.advance(1);
  expect(exits).toEqual([]);
  await clock.advance(30_000);
  expect(exits).toEqual([]);
  await clock.advance(30_000);
  expect(exits).toEqual([{ names: ["sqlite"], code: WEDGED }]);
  expect(WEDGED).not.toBe(0);
  expect(logs).toEqual([{ stage: "watchdog_exit", fields: { probes: ["sqlite"] } }]);
  stop();
});

for (const statuses of [
  ["failed", "ok", "failed", "failed", "failed"],
  ["failed", "unknown", "failed", "unknown", "failed"],
] satisfies HealthStatus[][]) {
  test(`watchdog rounds ${statuses.join(", ")}: only ok resets, unknown preserves strikes`, async () => {
    const clock = new FakeClock();
    let round = 0;
    const exits: string[][] = [];
    const stop = startWatchdog({
      clock, probe: async () => [{ name: "executor", status: statuses[round++]! }],
      exit: (names) => { exits.push(names); }, onStage: () => {},
    });
    await clock.advance((statuses.length - 1) * 30_000);
    expect(exits).toEqual([]);
    await clock.advance(30_000);
    expect(exits).toEqual([["executor"]]);
    stop();
    await clock.advance(60_000);
    expect(round).toBe(statuses.length);
  });
}

test("a failed probe counts even alongside unknown; unknown rounds add up too", async () => {
  const clock = new FakeClock();
  let failed = false;
  const exits: string[][] = [];
  const stop = startWatchdog({
    clock,
    probe: async () => [
      { name: "executor", status: "unknown" },
      { name: "sqlite", status: failed ? "failed" : "ok" },
    ],
    exit: (names) => { exits.push(names); }, onStage: () => {},
  });
  // Four unknown-bearing rounds: the first three are one failure (s-guard-1), the fourth starts a
  // new count, so nothing exits yet.
  await clock.advance(120_000);
  expect(exits).toEqual([]);
  // Two failed rounds are the second and third strike: the process exits on the second.
  failed = true;
  await clock.advance(30_000);
  expect(exits).toEqual([]);
  await clock.advance(30_000);
  expect(exits).toEqual([["sqlite"]]);
  stop();
});

test("three consecutive unknown rounds count as one failure; ok resets the count", async () => {
  const clock = new FakeClock();
  const rounds: HealthStatus[] = [];
  let scripted: HealthStatus[] = [
    "unknown", "unknown", "ok", // two unknowns, then ok: the count starts over.
    "unknown", "unknown", "ok", // the same again: still no failure.
  ];
  const exits: { names: string[]; code: number }[] = [];
  const logs: unknown[] = [];
  const stop = startWatchdog({
    clock,
    probe: async () => {
      const status = scripted.shift() ?? "unknown";
      rounds.push(status);
      return [{ name: "executor", status }];
    },
    exit: (names, code) => { exits.push({ names, code }); },
    onStage: (stage, fields) => { logs.push({ stage, fields }); },
  });
  // Six rounds, no three unknowns in a row: no failure at all.
  await clock.advance(6 * 30_000);
  expect(exits).toEqual([]);
  // Nine consecutive unknown rounds are three failures: the process exits on the ninth, and the
  // exit line names the unknown probe.
  await clock.advance(9 * 30_000);
  expect(rounds.slice(-9)).toEqual(Array(9).fill("unknown"));
  expect(exits).toEqual([{ names: ["executor"], code: WEDGED }]);
  expect(logs).toEqual([{ stage: "watchdog_exit", fields: { probes: ["executor"] } }]);
  stop();
});

test("stopping the watchdog cancels future checks", async () => {
  const clock = new FakeClock();
  let rounds = 0;
  const stop = startWatchdog({
    clock, probe: async () => { rounds++; return []; },
    exit: () => { throw new Error("stopped watchdog must not exit"); }, onStage: () => {},
  });
  stop();
  await clock.advance(120_000);
  expect(rounds).toBe(0);
});

test("every round also reaps terminal tasks' executor groups (s-reap-1)", async () => {
  const clock = new FakeClock();
  let rounds = 0;
  const stop = startWatchdog({
    clock,
    probe: async () => [],
    reap: () => { rounds++; },
    exit: () => { throw new Error("a reaping round must not exit"); }, onStage: () => {},
  });
  await clock.advance(30_000);
  await clock.advance(30_000);
  expect(rounds).toBe(2);
  stop();
  await clock.advance(30_000);
  expect(rounds).toBe(2);
});

test("startup watchdog fires with a non-zero exit at 300 seconds", async () => {
  const clock = new FakeClock();
  const exits: number[] = [];
  startStartupWatchdog({ clock, exit: (code) => { exits.push(code); } });
  await clock.advance(299_999);
  expect(exits).toEqual([]);
  await clock.advance(1);
  expect(exits).toEqual([WEDGED]);
});

test("a live gateway disarms the startup watchdog", async () => {
  const clock = new FakeClock();
  const exits: number[] = [];
  const disarm = startStartupWatchdog({ clock, exit: (code) => { exits.push(code); } });
  await clock.advance(299_999);
  disarm();
  await clock.advance(300_000);
  expect(exits).toEqual([]);
});
