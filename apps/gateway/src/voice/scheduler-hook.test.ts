// The `onAnnouncement` moments of the SpeechScheduler (i79): "speaking" right before the batch is
// spoken, then the outcome — "acknowledged" after the page's ack, "returned_pending" after an
// interruption or an ack timeout. A fixed `requestLine` never reports. Fake clock as scheduler.test.ts.

import { expect, test } from "bun:test";
import type { Notification } from "../types";
import { ACK_WINDOW_MS, QUIET_TAIL_MS, SpeechScheduler } from "./scheduler";
import type { Clock } from "./turn";

/** A clock the test advances; due timers run in order, so the waits are plain calls. */
const makeClock = () => {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: Clock = {
    now: () => now,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  };
  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].callback();
    }
    now = target;
  };
  return { clock, advance };
};

const notification = (id: string): Notification => ({
  id,
  taskId: "t-1",
  revision: 2,
  kind: "completed",
  text: "task t-1 finished: all checks passed",
});

type Phase = "speaking" | "acknowledged" | "returned_pending";

type Setup = {
  scheduler: SpeechScheduler;
  calls: [string[], Phase][];
  setSpoken(outcome: "played" | "interrupted"): void;
  flush(ms: number): Promise<void>;
};

const setup = (): Setup => {
  const { clock, advance } = makeClock();
  let outcome: "played" | "interrupted" = "played";
  const calls: [string[], Phase][] = [];
  const scheduler = new SpeechScheduler({
    speak: (deltas) => {
      void drain(deltas);
      return Promise.resolve(outcome);
    },
    announce: () =>
      (async function* () {
        yield "";
      })(),
    activity: () => "idle",
    onAnnouncement: (batch, phase) => calls.push([batch.map((item) => item.id), phase]),
    clock,
  });
  const flush = async (ms: number) => {
    const step = 250;
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      advance(step);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  };
  return { scheduler, calls, setSpoken: (next) => (outcome = next), flush };
};

async function drain(deltas: AsyncIterable<string>) {
  for await (const delta of deltas) void delta;
}

test("a played batch then onNotificationAck gives speaking then acknowledged", async () => {
  const { scheduler, calls, flush } = setup();
  const result = scheduler.requestAnnouncement([notification("n-1")]);
  await flush(QUIET_TAIL_MS + 500);
  expect(calls).toEqual([[["n-1"], "speaking"]]);
  scheduler.onNotificationAck("n-1");
  expect(await result).toBe("acknowledged");
  expect(calls).toEqual([[["n-1"], "speaking"], [["n-1"], "acknowledged"]]);
});

test("an interrupted speak gives speaking then returned_pending", async () => {
  const { scheduler, calls, setSpoken, flush } = setup();
  setSpoken("interrupted");
  const result = scheduler.requestAnnouncement([notification("n-1")]);
  await flush(QUIET_TAIL_MS + 500);
  expect(await result).toBe("returned_pending");
  expect(calls).toEqual([[["n-1"], "speaking"], [["n-1"], "returned_pending"]]);
});

test("an ack timeout gives speaking then returned_pending", async () => {
  const { scheduler, calls, flush } = setup();
  const result = scheduler.requestAnnouncement([notification("n-1")]);
  await flush(QUIET_TAIL_MS + ACK_WINDOW_MS + 500);
  expect(await result).toBe("returned_pending");
  expect(calls).toEqual([[["n-1"], "speaking"], [["n-1"], "returned_pending"]]);
});

test("an interrupted announcement opens no ack window", async () => {
  const { scheduler, setSpoken, flush } = setup();
  setSpoken("interrupted");
  const windows: string[][] = [];
  const result = scheduler.requestAnnouncement([notification("n-1")], (ids) => windows.push(ids));
  await flush(QUIET_TAIL_MS + 500);
  expect(await result).toBe("returned_pending");
  expect(windows).toEqual([]);
});

test("the ack window hook is called once with the ids, after the batch was spoken", async () => {
  const { scheduler, calls, flush } = setup();
  const windows: string[][] = [];
  const seen: string[][] = [];
  const result = scheduler.requestAnnouncement(
    [notification("n-1"), notification("n-2")],
    (ids) => {
      windows.push(ids);
      seen.push(calls.map(([, phase]) => phase));
    },
  );
  await flush(QUIET_TAIL_MS + 500);
  expect(windows).toEqual([["n-1", "n-2"]]);
  // The window opens after the batch was spoken.
  expect(seen).toEqual([["speaking"]]);
  scheduler.onNotificationAck("n-1");
  expect(await result).toBe("acknowledged");
  // The window is opened once, not again when the ack arrives.
  expect(windows).toHaveLength(1);
});

test("a fixed line gives no call", async () => {
  const { scheduler, calls, flush } = setup();
  let result: "spoken" | "returned_pending" | undefined;
  void scheduler.requestLine("Today's voice budget is spent.").then((value) => {
    result = value;
  });
  await flush(QUIET_TAIL_MS + 500);
  expect(result).toBe("spoken");
  expect(calls).toEqual([]);
});
