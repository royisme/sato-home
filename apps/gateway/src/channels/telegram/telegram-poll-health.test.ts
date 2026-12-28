// The poll's health timestamp (`channels/telegram/telegram-poll.ts`, s-tg-18): grammY owns the loop and its
// error backoff now, so what this file reports is when the wire last answered a getUpdates.
// A hung long poll freezes that timestamp and the telegram probe goes unhealthy; stop() aborts
// the hung request and returns promptly. The Bot API is the fake server, whose queued hang never
// answers, and the clock is virtual because the probe reads the timestamp, not the wall.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHealth, TELEGRAM_FRESH_MS } from "../../ops/health";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { createTelegramApi } from "./telegram-api";
import { createTelegramPoll } from "./telegram-poll";

/** Resolve when the fake server has seen the getUpdates that then hangs. */
async function untilHung(calls: { method: string }[]): Promise<void> {
  for (let round = 0; !calls.some((call) => call.method === "getUpdates"); round += 1) {
    if (round > 500) throw new Error("timed out waiting for the hung getUpdates");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** Resolve when the fake server has seen `count` getUpdates calls arrive. */
async function untilGetUpdates(calls: { method: string }[], count: number): Promise<void> {
  for (let round = 0; calls.filter((call) => call.method === "getUpdates").length < count; round += 1) {
    if (round > 500) throw new Error("timed out waiting for getUpdates calls");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

test("a hung getUpdates leaves the timestamp stale and turns the probe unhealthy", async () => {
  const server = startFakeTelegram();
  const home = mkdtempSync(join(tmpdir(), "poll-health-"));
  let now = 0;
  const poll = createTelegramPoll({
    api: createTelegramApi({ token: "fake", baseUrl: server.baseUrl }),
    allowedChats: [],
    seenPath: join(home, "seen.json"),
    now: () => now,
    handlers: { onCallback: async () => {}, onMessage: () => {} },
  });
  const health = createHealth({
    probes: [],
    clock: { now: () => now, setTimer: () => 0, clearTimer: () => {} },
  });
  health.watchTelegram(poll.lastPoll);
  const telegramOk = async () => (await health.run()).find((probe) => probe.name === "telegram")!.status === "ok";
  // The queued hang holds the one getUpdates the loop is in; the unqueued answer the stop path
  // confirms the offset with is an empty batch.
  server.queue("getUpdates", { status: 200, body: { ok: true, result: [] }, hang: true });
  poll.start();
  try {
    await untilHung(server.calls);
    // No answer has arrived, but the poll is still within its initial health window.
    now += 100_000;
    expect(await telegramOk()).toBe(true);
    // More than three fetch timeouts' worth of silence later, the loop is stuck.
    now += TELEGRAM_FRESH_MS + 1;
    expect(await telegramOk()).toBe(false);
    // stop() aborts the hung request and does not wait for it.
    const stoppedAt = Date.now();
    await poll.stop();
    expect(Date.now() - stoppedAt).toBeLessThan(5000);
  } finally {
    health.stop();
    server.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test.each(["transport", "api"] as const)("failed getUpdates leaves the probe failed after 300 s (%s)", async (failure) => {
  let now = 0;
  const api = createTelegramApi({ token: "fake", fetch: Object.assign(async () => {
    if (failure === "transport") throw new Error("network unavailable");
    return Response.json({ ok: false, error_code: 400, description: "Bad Request" });
  }, { preconnect: fetch.preconnect }) });
  const poll = createTelegramPoll({
    api, allowedChats: [], seenPath: ".pi-runs/s-fix-2/unused-seen.json", now: () => now,
    handlers: { onCallback: async () => {}, onMessage: () => {} },
  });
  const health = createHealth({
    probes: [],
    clock: { now: () => now, setTimer: () => 0, clearTimer: () => {} },
  });
  health.watchTelegram(poll.lastPoll);
  const telegramStatus = async () => (await health.run()).find((probe) => probe.name === "telegram")!.status;
  try {
    // Exercise the poll's installed API transformer directly; grammY's retry loop is unchanged.
    now = TELEGRAM_FRESH_MS;
    expect((await api.call("getUpdates", {})).ok).toBe(false);
    expect(await telegramStatus()).toBe("ok");
    now += 1;
    expect((await api.call("getUpdates", {})).ok).toBe(false);
    expect(poll.lastPoll()).toBe(0);
    expect(await telegramStatus()).toBe("failed");
  } finally { health.stop(); }
});

test("an empty getUpdates answer stamps completion time, not request time", async () => {
  let now = 0;
  const answer = Promise.withResolvers<Response>();
  const api = createTelegramApi({ token: "fake", fetch: Object.assign(() => answer.promise, { preconnect: fetch.preconnect }) });
  const poll = createTelegramPoll({
    api, allowedChats: [], seenPath: ".pi-runs/s-fix-2/unused-seen.json", now: () => now,
    handlers: { onCallback: async () => {}, onMessage: () => {} },
  });
  now = 100_000;
  const pending = api.call("getUpdates", {});
  expect(poll.lastPoll()).toBe(0);
  now = 200_000;
  answer.resolve(Response.json({ ok: true, result: [] }));
  expect(await pending).toEqual({ ok: true, result: [] });
  expect(poll.lastPoll()).toBe(now);
});

test("lastSuccess is undefined at start, set by an ok getUpdates, unchanged by a hung one", async () => {
  const server = startFakeTelegram();
  const home = mkdtempSync(join(tmpdir(), "poll-success-"));
  let now = 0;
  const poll = createTelegramPoll({
    api: createTelegramApi({ token: "fake", baseUrl: server.baseUrl }),
    allowedChats: [],
    seenPath: join(home, "seen.json"),
    now: () => now,
    handlers: { onCallback: async () => {}, onMessage: () => {} },
  });
  // Startup is not a success: `lastPoll` starts at now(), `lastSuccess` starts undefined.
  expect(poll.lastPoll()).toBe(0);
  expect(poll.lastSuccess()).toBeUndefined();
  // The loop's first getUpdates is answered ok (an empty batch), the second one hangs; grammY
  // issues the second only after the first answer arrived, so two calls seen means one success.
  server.queue("getUpdates", { status: 200, body: { ok: true, result: [] } });
  server.queue("getUpdates", { status: 200, body: { ok: true, result: [] }, hang: true });
  now = 50_000;
  poll.start();
  try {
    await untilGetUpdates(server.calls, 2);
    expect(poll.lastSuccess()).toBe(50_000);
    // The hung attempt never answers, so the clock can move without moving the timestamp.
    now = 100_000;
    expect(poll.lastSuccess()).toBe(50_000);
  } finally {
    await poll.stop();
    server.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
