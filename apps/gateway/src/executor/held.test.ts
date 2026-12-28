// The stand-in of a held question (k-askhold-1): the calls the recovery tests do not reach.
import { expect, test } from "bun:test";
import type { TaskEvent, TaskHandle } from "./types";
import { holdQuestion } from "./held";

const HELD = { requestId: "req-1", sessionId: "session-1" };

/** A real handle's stand-in for the test: records the calls it gets and yields the given events. */
const fakeReal = (calls: string[], events: TaskEvent[] = []): TaskHandle => ({
  events: {
    async *[Symbol.asyncIterator]() {
      yield* events;
    },
  },
  steer: async (text, mode) => {
    calls.push(`steer ${mode} ${text}`);
  },
  cancel: async () => {
    calls.push("cancel");
  },
  answer: () => undefined,
  choose: (requestId, value) => {
    calls.push(`choose ${requestId} ${value}`);
    return true;
  },
  sessionId: "session-2",
});

const drain = async (handle: TaskHandle): Promise<TaskEvent[]> => {
  const seen: TaskEvent[] = [];
  for await (const event of handle.events) seen.push(event);
  return seen;
};

test("a choose with another request id or with empty text starts nothing", () => {
  const starts: (string | undefined)[] = [];
  const handle = holdQuestion(HELD, async (answer) => {
    starts.push(answer);
    return fakeReal([]);
  });

  expect(handle.choose?.("req-other", "Upload")).toBe(false);
  expect(handle.choose?.(HELD.requestId, "")).toBe(false);
  expect(starts).toEqual([]);
  expect(handle.sessionId).toBe("session-1");
});

test("a second choose after the start goes to the real handle, and start runs once", async () => {
  const starts: (string | undefined)[] = [];
  const calls: string[] = [];
  const real = fakeReal(calls, [{ type: "init", sessionId: "session-2" }]);
  const handle = holdQuestion(HELD, async (answer) => {
    starts.push(answer);
    return real;
  });

  expect(handle.choose?.(HELD.requestId, "Upload")).toBe(true);
  expect(await drain(handle)).toEqual([{ type: "init", sessionId: "session-2" }]);
  expect(handle.choose?.(HELD.requestId, "Wait")).toBe(true);

  expect(starts).toEqual(["Upload"]);
  expect(calls).toEqual(["choose req-1 Wait"]);
  expect(handle.sessionId).toBe("session-2");
});

test("a start that rejects ends the stream with one failed result", async () => {
  const handle = holdQuestion(HELD, async () => {
    throw new Error("pi could not start");
  });

  expect(handle.choose?.(HELD.requestId, "Upload")).toBe(true);

  expect(await drain(handle)).toEqual([{ type: "result", ok: false, text: "pi could not start", costUsd: 0 }]);
  // The driver's cancel in its `finally` finds nothing to stop.
  await handle.cancel();
});

test("a cancel after the stream ended does nothing, and nothing starts after it", async () => {
  const starts: (string | undefined)[] = [];
  const handle = holdQuestion(HELD, async (answer) => {
    starts.push(answer);
    return fakeReal([]);
  });

  await handle.cancel();
  expect(await drain(handle)).toEqual([
    { type: "result", ok: false, text: "cancelled while waiting for the owner's answer", costUsd: 0 },
  ]);
  await handle.cancel();
  expect(handle.choose?.(HELD.requestId, "Upload")).toBe(false);
  expect(starts).toEqual([]);
});
