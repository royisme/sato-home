// Purpose: tests 10 s media feed window counting, pause handling, lag clamping, partial end, and startLagProbe (d-feedgap-1).

import { describe, expect, test } from "bun:test";
import { FEED_WINDOW_MS, createFeedMeter, startLagProbe } from "./feed-meter";

describe("createFeedMeter", () => {
  test("closes a 10 s window with gap stats, lag max, and restarts counters at zero", () => {
    const meter = createFeedMeter();

    expect(meter.end(500)).toBeUndefined();

    meter.lag(-5);
    meter.lag(30);

    expect(meter.sent(0, 20)).toBeUndefined();
    expect(meter.sent(20, 20)).toBeUndefined();
    expect(meter.sent(40, 20)).toBeUndefined();
    expect(meter.sent(100, 20)).toBeUndefined();

    const first = meter.sent(FEED_WINDOW_MS, 20);
    expect(first).toEqual({
      windowMs: 10_000,
      frames: 5,
      audioMs: 100,
      maxGapMs: 9900,
      gapsOver40: 2,
      loopLagMs: 30,
    });

    // After a closed window counters start at zero, while last send time stays for the next gap.
    expect(meter.sent(10_060, 20)).toBeUndefined();
    const second = meter.end(10_080);
    expect(second).toEqual({
      windowMs: 80,
      frames: 1,
      audioMs: 20,
      maxGapMs: 60,
      gapsOver40: 1,
      loopLagMs: 0,
    });
    // Closing an already-empty meter after end() returns undefined.
    expect(meter.end(10_100)).toBeUndefined();
  });

  test("pause skips gap measurement on the next send and end resets everything", () => {
    const meter = createFeedMeter();

    expect(meter.sent(0, 20)).toBeUndefined();
    meter.pause();
    expect(meter.sent(5_000, 20)).toBeUndefined();

    const window = meter.end(5_020);
    expect(window).toEqual({
      windowMs: 5020,
      frames: 2,
      audioMs: 40,
      maxGapMs: 0,
      gapsOver40: 0,
      loopLagMs: 0,
    });
    expect(meter.end(5_050)).toBeUndefined();
  });
});

describe("startLagProbe", () => {
  test("reports busy-loop delay as lag and stops calling after stop()", async () => {
    let maxLag = -Infinity;
    let calls = 0;
    const stop = startLagProbe((ms) => {
      calls += 1;
      if (ms > maxLag) maxLag = ms;
    }, 5);

    const busyUntil = performance.now() + 30;
    while (performance.now() < busyUntil) {
      // intentional short busy wait to block the event loop in the lag test
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    stop();
    const callsAtStop = calls;
    expect(maxLag).toBeGreaterThanOrEqual(20);

    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(callsAtStop);
  });
});
