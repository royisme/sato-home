// Health probes preserve tri-state results, expose liveness and refuse tasks when preflight fails.
import { expect, test } from "bun:test";
import { openDb } from "../db/open";
import { SqliteTaskController } from "../agent/tasks";
import { startGateway } from "../channels/page/gateway";
import { createHealth, runProbes, taskProbes, TELEGRAM_FRESH_MS, type HealthStatus } from "./health";

test("probe aggregation preserves tri-state and reports exceptions as unknown without error contents", async () => {
  expect(await runProbes([
    { name: "good", check: async () => true },
    { name: "false", check: () => false },
    { name: "throws", check: () => { throw new Error("private details"); } },
    { name: "rejects", check: async () => { throw new Error("private details"); } },
    { name: "unknown", check: () => "unknown" },
    { name: "failed", check: () => "failed" },
    { name: "ok", check: () => "ok" },
  ])).toEqual([
    { name: "good", status: "ok" }, { name: "false", status: "failed" },
    { name: "throws", status: "unknown" }, { name: "rejects", status: "unknown" },
    { name: "unknown", status: "unknown" }, { name: "failed", status: "failed" }, { name: "ok", status: "ok" },
  ]);
  expect(await runProbes([])).toEqual([]);
});

test("real SQLite SELECT 1 and the selected executor check feed the same probes", async () => {
  const db = await openDb(":memory:");
  try {
    expect(await runProbes(taskProbes(db.database, async () => "failed"))).toEqual([
      { name: "sqlite", status: "ok" }, { name: "executor", status: "failed" },
    ]);
  } finally { await db.close(); }
});

test("heartbeat detects stale polling and event-loop stalls; disabled Telegram is skipped", async () => {
  let now = 0;
  let callback = () => {};
  let lastPoll: number | undefined = 0;
  let cleared = false;
  const health = createHealth({
    probes: [],
    clock: {
      now: () => now,
      setTimer: (tick) => { callback = tick; return tick; },
      clearTimer: () => { cleared = true; },
    },
  });
  health.watchTelegram(() => lastPoll);
  expect((await health.run()).every((result) => result.status === "ok")).toBe(true);
  now = TELEGRAM_FRESH_MS + 1;
  callback();
  expect(await health.run()).toEqual([
    { name: "telegram", status: "failed" }, { name: "event_loop", status: "failed" },
  ]);
  health.resetLag();
  lastPoll = undefined;
  expect((await health.run()).every((result) => result.status === "ok")).toBe(true);
  health.stop();
  expect(cleared).toBe(true);
});

test("last() is undefined before the first round, then holds the latest of run() and report()", async () => {
  let ok = true;
  const health = createHealth({
    probes: [{ name: "flip", check: () => ok }],
    clock: { now: () => 0, setTimer: () => 0, clearTimer: () => {} },
  });
  expect(health.last()).toBeUndefined();
  await health.run();
  expect(health.last()).toEqual([
    { name: "flip", status: "ok" },
    { name: "telegram", status: "ok" },
    { name: "event_loop", status: "ok" },
  ]);
  ok = false;
  const report = await health.report();
  expect(report.probes).toEqual([
    { name: "flip", status: "failed" },
    { name: "telegram", status: "ok" },
    { name: "event_loop", status: "ok" },
  ]);
  expect(health.last()).toEqual(report.probes);
  health.stop();
});

test("event-loop probe measures tick gaps, accepts five seconds, and forgets prior windows and startup", async () => {
  let now = 0;
  let sample = () => {};
  const health = createHealth({
    probes: [],
    clock: { now: () => now, setTimer: (tick) => { sample = tick; return tick; }, clearTimer: () => {} },
  });
  const loopOk = async () => (await health.run()).find((probe) => probe.name === "event_loop")!.status === "ok";
  // Startup stalls are excluded by the reset immediately before starting the watchdog.
  now = 60_000;
  sample();
  health.resetLag();
  expect(await loopOk()).toBe(true);
  for (const gap of [2000, 4999, 5000]) {
    now += gap;
    expect(await loopOk()).toBe(true); // even before the delayed sampler gets to run
    sample();
    expect(await loopOk()).toBe(true);
  }
  now += 5001;
  expect(await loopOk()).toBe(false);
  sample();
  now += 1000;
  sample();
  expect(await loopOk()).toBe(false); // maximum still covers this probe window
  health.resetLag();
  expect(await loopOk()).toBe(true);
  now += 1000;
  sample();
  expect(await loopOk()).toBe(true);
  // A startup/reset can also occur while the sampler callback is still pending.
  now += 60_000;
  health.resetLag();
  sample();
  expect(await loopOk()).toBe(true);
  health.stop();
});

test("GET /healthz shares the loopback gateway, returns 503 for failed or unknown probes", async () => {
  let status: HealthStatus = "ok";
  const gateway = startGateway({
    port: 0,
    createTurn: () => { throw new Error("no voice connection in health test"); },
    state: async () => { throw new Error("no page state in health test"); },
    health: async () => ({ probes: [{ name: "sqlite", status }], providers: [] }),
    onClientState: () => {}, onNotificationAck: () => {},
  });
  const url = `http://127.0.0.1:${gateway.port}/healthz`;
  try {
    const healthy = await fetch(url);
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toEqual({ probes: [{ name: "sqlite", status: "ok" }], providers: [] });
    for (const unhealthy of ["failed", "unknown"] as const) {
      status = unhealthy;
      expect((await fetch(url)).status).toBe(503);
    }
    expect((await fetch(url, { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await fetch(url, { method: "POST" })).status).toBe(404);
  } finally { gateway.stop(); }
});

test("a degraded provider is in the body and never makes the liveness verdict fail", async () => {
  const gateway = startGateway({
    port: 0,
    createTurn: () => { throw new Error("no voice connection in health test"); },
    state: async () => { throw new Error("no page state in health test"); },
    health: async () => ({
      probes: [{ name: "sqlite", status: "ok" }],
      providers: [{ name: "stt", status: "ok" }, { name: "tts", status: "degraded" }],
    }),
    onClientState: () => {}, onNotificationAck: () => {},
  });
  const url = `http://127.0.0.1:${gateway.port}/healthz`;
  try {
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      probes: [{ name: "sqlite", status: "ok" }],
      providers: [{ name: "stt", status: "ok" }, { name: "tts", status: "degraded" }],
    });
  } finally { gateway.stop(); }
});

test("failed task preflight refuses before creating or launching a task, and says why", async () => {
  const db = await openDb(":memory:");
  let launches = 0;
  const controller = new SqliteTaskController({
    database: db.database, now: () => 0,
    root: process.cwd(),
    health: async () => "the sandbox did not start: Operation not permitted",
    launch: async () => { launches++; },
  });
  try {
    expect(await controller.start({ requestKey: "test", objective: "test", constraints: [], acceptance: [] }))
      .toEqual({ refused: "the task cannot start: the sandbox did not start: Operation not permitted" });
    expect(launches).toBe(0);
    expect(await db.database.all("SELECT * FROM ha_tasks")).toEqual([]);
  } finally { await db.close(); }
});
