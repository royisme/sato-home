// Proves the voice scheduler plays an announcement only at a quiet moment and handles acks, barge-ins and fixed lines.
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

type Setup = {
  scheduler: SpeechScheduler;
  spoken: Notification[][];
  /** Every delta text the Turn was handed, fixed lines and streams alike. */
  texts: string[];
  stages: string[];
  setActivity(activity: "idle" | "user" | "reply"): void;
  setSpoken(outcome: "played" | "interrupted"): void;
  /** Advance the fake clock in steps, draining the scheduler's promises between them. */
  flush(ms: number): Promise<void>;
};

const setup = (): Setup => {
  const { clock, advance } = makeClock();
  let activity: "idle" | "user" | "reply" = "idle";
  let outcome: "played" | "interrupted" = "played";
  const spoken: Notification[][] = [];
  const texts: string[] = [];
  const stages: string[] = [];
  const scheduler = new SpeechScheduler({
    speak: (deltas) => {
      // The scheduler hands the Turn a delta stream; a real Turn reads it with TTS.
      void drain(deltas, texts);
      return Promise.resolve(outcome);
    },
    announce: (batch) => {
      spoken.push(batch);
      return (async function* () {
        yield "";
      })();
    },
    activity: () => activity,
    onStage: (stage) => {
      stages.push(stage);
    },
    clock,
  });
  const flush = async (ms: number) => {
    const step = 250;
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      advance(step);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  };
  return {
    scheduler,
    spoken,
    texts,
    stages,
    setActivity: (next) => {
      activity = next;
    },
    setSpoken: (next) => {
      outcome = next;
    },
    flush,
  };
};

async function drain(deltas: AsyncIterable<string>, into: string[]) {
  for await (const delta of deltas) into.push(delta);
}

test("state follows the owner, the reply and the announcement", () => {
  const { scheduler, setActivity } = setup();
  expect(scheduler.state()).toBe("IDLE");
  setActivity("user");
  expect(scheduler.state()).toBe("USER_SPEAKING");
  setActivity("reply");
  expect(scheduler.state()).toBe("REPLY_SPEAKING");
  setActivity("idle");
  expect(scheduler.state()).toBe("IDLE");
});

test("an announcement waits while the owner speaks and a reply plays", async () => {
  const { scheduler, spoken, setActivity, flush } = setup();
  setActivity("user");
  const result = scheduler.requestAnnouncement([notification("n-1")]);
  await flush(5_000);
  expect(spoken).toHaveLength(0);

  setActivity("reply");
  await flush(5_000);
  expect(spoken).toHaveLength(0);

  setActivity("idle");
  await flush(QUIET_TAIL_MS - 500);
  expect(spoken).toHaveLength(0);

  await flush(1_000);
  expect(spoken).toHaveLength(1);
  expect(spoken[0]!.map((item) => item.id)).toEqual(["n-1"]);
  expect(scheduler.state()).toBe("ACK_WINDOW");
  await flush(ACK_WINDOW_MS);
  expect(await result).toBe("returned_pending");
});

test("a quiet tail the owner interrupts starts the wait over", async () => {
  const { scheduler, spoken, setActivity, flush } = setup();
  const result = scheduler.requestAnnouncement([notification("n-1")]);
  await flush(QUIET_TAIL_MS - 250);
  setActivity("user");
  await flush(1_000);
  expect(spoken).toHaveLength(0);

  setActivity("idle");
  await flush(QUIET_TAIL_MS + 500);
  expect(spoken).toHaveLength(1);
  await flush(ACK_WINDOW_MS);
  expect(await result).toBe("returned_pending");
});

test("an ack inside the window acknowledges the announcement", async () => {
  const { scheduler, spoken, flush } = setup();
  const result = scheduler.requestAnnouncement([notification("n-1")]);
  await flush(QUIET_TAIL_MS + 500);
  expect(spoken).toHaveLength(1);
  expect(scheduler.state()).toBe("ACK_WINDOW");

  scheduler.onNotificationAck("n-1");
  expect(await result).toBe("acknowledged");
  expect(scheduler.state()).toBe("IDLE");
});

test("an ack for another notification or after the window changes nothing", async () => {
  const { scheduler, stages, flush } = setup();
  const result = scheduler.requestAnnouncement([notification("n-1")]);
  await flush(QUIET_TAIL_MS + 500);
  scheduler.onNotificationAck("n-2");
  expect(scheduler.state()).toBe("ACK_WINDOW");

  await flush(ACK_WINDOW_MS);
  expect(await result).toBe("returned_pending");
  expect(stages).toContain("announcement_ack_timeout");
  scheduler.onNotificationAck("n-1");
  expect(scheduler.state()).toBe("IDLE");
});

test("an announcement cut off by a barge-in returns to pending without a window", async () => {
  const { scheduler, setSpoken, stages, flush } = setup();
  setSpoken("interrupted");
  const result = scheduler.requestAnnouncement([notification("n-1")]);
  await flush(QUIET_TAIL_MS + 500);
  expect(await result).toBe("returned_pending");
  expect(stages).toContain("announcement_interrupted");
  expect(stages).not.toContain("announcement_ack_timeout");
  expect(scheduler.state()).toBe("IDLE");
});

// A model's reply stream (the away turn, k-away-1) plays at the quiet moment like a fixed line,
// with no announcement batch and no ack window.
test("requestSpeech plays a stream at the quiet moment, without a batch or an ack window", async () => {
  const { scheduler, spoken, texts, flush } = setup();
  let result: "spoken" | "returned_pending" | undefined;
  void scheduler
    .requestSpeech(async function* () {
      yield "You were away; ";
      yield "a task finished.";
    })
    .then((value) => {
      result = value;
    });
  await flush(QUIET_TAIL_MS + 500);
  expect(spoken).toHaveLength(0);
  expect(texts.join("")).toBe("You were away; a task finished.");
  expect(scheduler.state()).toBe("IDLE");
  expect(result).toBe("spoken");
});

// A fixed line (a spend line, an approval's confirm) still speaks its exact text at the quiet
// moment, with no model call and no ack window.
test("a fixed line is spoken at the quiet moment without a model or an ack window", async () => {
  const { scheduler, spoken, texts, flush } = setup();
  let result: "spoken" | "returned_pending" | undefined;
  void scheduler.requestLine("Today's voice budget is spent.").then((value) => {
    result = value;
  });
  await flush(QUIET_TAIL_MS + 500);
  expect(spoken).toHaveLength(0);
  expect(texts).toEqual(["Today's voice budget is spent."]);
  expect(scheduler.state()).toBe("IDLE");
  expect(result).toBe("spoken");
});
