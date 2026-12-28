// The durable contact (`ha.contact`, architecture 9): one attempt per phase, the retry gaps, the
// night queue, the initiator of every attempt and the end of a contact that failed for good.
// Caller: `bun test`. The phase is driven directly, with a fake clock, a fake presence and a fake
// scheduler; no task runs, no provider is reached. The fixtures are in `contact-fixture.ts`.

import { expect, test } from "bun:test";
import {
  AFTERNOON,
  EVENING,
  MORNING,
  MINUTE,
  NIGHT,
  absent,
  present,
  setup,
} from "./contact-fixture";

test("an owner who is there hears the row once, and the row is acknowledged", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();
    const run = await s.attempt(made.id);

    expect(s.batches).toHaveLength(1);
    expect(s.batches[0]![0]).toMatchObject({ id: made.id, taskId: "t-1", text: "done" });
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged", attemptCount: 0 });
    // An owner who is there is spoken to, never texted (s-tg-8).
    expect(s.texts).toEqual([]);
    expect(run.terminal).toEqual({ status: "completed", result: null });
    expect(run.sleep).toBeUndefined();
  } finally {
    await s.close();
  }
});

test("a row left speaking by a kill is spoken again", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();
    // A kill left the row speaking: the next attempt speaks it again (i50).
    await s.notifier.markSpeaking([made.id]);

    const run = await s.attempt(made.id);
    expect(s.batches).toHaveLength(1);
    expect(s.batches[0]![0]).toMatchObject({ id: made.id });
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });
    expect(run.terminal).toEqual({ status: "completed", result: null });
    expect(run.sleep).toBeUndefined();
  } finally {
    await s.close();
  }
});

test("a row left waiting_ack by a kill is spoken again", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();
    // A kill left the row waiting for an ack that never came (i50).
    await s.notifier.markWaitingAck([made.id]);

    const run = await s.attempt(made.id);
    expect(s.batches).toHaveLength(1);
    expect(s.batches[0]![0]).toMatchObject({ id: made.id });
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });
    expect(run.terminal).toEqual({ status: "completed", result: null });
    expect(run.sleep).toBeUndefined();
  } finally {
    await s.close();
  }
});

test("the row waits for the ack while the window is open, and is acknowledged after it", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();

    const run = await s.attempt(made.id);
    expect(s.ackWindows).toEqual([[made.id]]);
    expect(s.windowStatus).toEqual(["waiting_ack"]);
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });
    expect(run.terminal).toEqual({ status: "completed", result: null });
  } finally {
    await s.close();
  }
});

test("an interrupted announcement opens no window and the row goes back to pending", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();
    // The announcement was cut off: the scheduler never opens the ack window.
    s.results.push("returned_pending");

    const run = await s.attempt(made.id);
    expect(s.ackWindows).toEqual([]);
    expect(await s.row(made.id)).toMatchObject({ status: "pending", attemptCount: 1 });
    expect(run.sleep).toBeDefined();
  } finally {
    await s.close();
  }
});

test("an interrupted announcement waits 15 minutes and the second attempt is heard", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();
    // The announcement was cut off: the scheduler says so.
    s.results.push("returned_pending");

    const first = await s.attempt(made.id);
    expect(first.sleep).toEqual({
      until: AFTERNOON + 15 * MINUTE,
      checkpoint: { phase: "attempt", attempt: 1 },
    });
    expect(await s.row(made.id)).toMatchObject({
      status: "pending",
      attemptCount: 1,
      nextRetryAt: AFTERNOON + 15 * MINUTE,
      initiator: "proactive_timer",
    });
    expect(s.exhausted).toEqual([]);

    // The second attempt, 15 minutes later, is heard and acknowledged.
    s.setAt(AFTERNOON + 15 * MINUTE);
    const second = await s.attempt(made.id, 1);
    expect(s.batches).toHaveLength(2);
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });
    expect(second.terminal).toEqual({ status: "completed", result: null });
  } finally {
    await s.close();
  }
});

test("an owner who is never there spends the three gaps and the contact gives up", async () => {
  const s = await setup({ presence: absent });
  try {
    const made = await s.enqueue();

    const first = await s.attempt(made.id);
    expect(first.sleep).toEqual({
      until: AFTERNOON + 15 * MINUTE,
      checkpoint: { phase: "attempt", attempt: 1 },
    });
    expect(s.batches).toEqual([]);

    s.setAt(AFTERNOON + 15 * MINUTE);
    const second = await s.attempt(made.id, 1);
    expect(second.sleep).toEqual({
      until: AFTERNOON + 45 * MINUTE,
      checkpoint: { phase: "attempt", attempt: 2 },
    });

    s.setAt(AFTERNOON + 45 * MINUTE);
    const third = await s.attempt(made.id, 2);
    expect(third.sleep).toEqual({
      until: AFTERNOON + 105 * MINUTE,
      checkpoint: { phase: "attempt", attempt: 3 },
    });

    // The fourth attempt is the last one: the contact failed for good.
    s.setAt(AFTERNOON + 105 * MINUTE);
    const last = await s.attempt(made.id, 3);
    expect(last.sleep).toBeUndefined();
    expect(last.terminal).toEqual({ status: "completed", result: null });
    expect(s.exhausted).toHaveLength(1);
    expect(s.exhausted[0]).toMatchObject({ id: made.id });

    // The row is still pending: nothing was said, and nothing was lost.
    const row = await s.row(made.id);
    expect(row).toMatchObject({ status: "pending", attemptCount: 4 });
  } finally {
    await s.close();
  }
});

test("the night queue holds the row until 8:00, and the gap after it starts then", async () => {
  const s = await setup({ at: NIGHT });
  try {
    const made = await s.enqueue({ taskId: "t-1" });
    expect(await s.row(made.id)).toMatchObject({ status: "queued_quiet" });

    // Nothing is spoken at night: the contact waits for the end of the window.
    const night = await s.attempt(made.id);
    expect(night.sleep).toEqual({
      until: MORNING,
      checkpoint: { phase: "attempt", attempt: 0 },
    });
    expect(s.batches).toEqual([]);
    expect(await s.row(made.id)).toMatchObject({ status: "queued_quiet", initiator: "quiet_queue" });

    // 8:00: the queue is released and the row is heard.
    s.setAt(MORNING);
    const morning = await s.attempt(made.id);
    expect(s.batches).toHaveLength(1);
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });
    expect(morning.terminal).toEqual({ status: "completed", result: null });
  } finally {
    await s.close();
  }
});

test("a gap that lands in the night starts after it", async () => {
  const s = await setup({ at: EVENING });
  try {
    const made = await s.enqueue();
    // The announcement is cut off at 22:50; the 15-minute gap would land at 23:05.
    s.results.push("returned_pending");
    const run = await s.attempt(made.id);
    expect(run.sleep).toEqual({
      until: MORNING,
      checkpoint: { phase: "attempt", attempt: 1 },
    });
    expect(await s.row(made.id)).toMatchObject({
      nextRetryAt: MORNING,
      initiator: "proactive_timer",
    });
  } finally {
    await s.close();
  }
});

test("an approval is attempted at night, because it blocks a task", async () => {
  const s = await setup({ at: NIGHT });
  try {
    const made = await s.enqueue({ kind: "approval_needed", requestId: "req-1" });
    expect(await s.row(made.id)).toMatchObject({ status: "pending" });

    const run = await s.attempt(made.id);
    expect(run.sleep).toBeUndefined();
    expect(s.batches).toHaveLength(1);
    expect(s.batches[0]![0]).toMatchObject({ kind: "approval_needed", requestId: "req-1" });
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });
  } finally {
    await s.close();
  }
});

test("a row that merged into a newer one ends the contact without a word", async () => {
  const s = await setup();
  try {
    const first = await s.enqueue({ revision: 1, text: "first" });
    const second = await s.enqueue({ revision: 2, text: "second" });
    expect(await s.row(first.id)).toMatchObject({ status: "merged" });

    const run = await s.attempt(first.id);
    expect(s.batches).toEqual([]);
    expect(run.terminal).toEqual({ status: "completed", result: null });

    // The newer row has its own contact, and it is spoken.
    await s.attempt(second.id);
    expect(s.batches).toHaveLength(1);
    expect(s.batches[0]![0]).toMatchObject({ id: second.id, text: "second" });
  } finally {
    await s.close();
  }
});

test("a row the owner acknowledged elsewhere ends the contact without a word", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();
    await s.notifier.acknowledge(made.id);

    const run = await s.attempt(made.id);
    expect(s.batches).toEqual([]);
    expect(run.terminal).toEqual({ status: "completed", result: null });
  } finally {
    await s.close();
  }
});

test("an approval past its deadline ends the contact without a word", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue({
      kind: "approval_needed",
      requestId: "req-1",
      expiresAt: AFTERNOON - 1,
    });

    const run = await s.attempt(made.id);
    expect(s.batches).toEqual([]);
    expect(await s.row(made.id)).toMatchObject({ status: "expired" });
    expect(run.terminal).toEqual({ status: "completed", result: null });
  } finally {
    await s.close();
  }
});

test("every attempt records who caused it", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();
    // The first attempt is the scheduler's: it is the voice that says it.
    await s.attempt(made.id);
    expect((await s.row(made.id))?.initiator).toBe("scheduler");
  } finally {
    await s.close();
  }
});

// ---- s-tg-8: an away owner gets the row on the phone at once (T2 default) ----

test("away at 14:00 gets one text at once, the row stays live, and the next attempt speaks it", async () => {
  let here = false;
  const s = await setup({ presence: () => (here ? present() : absent()) });
  try {
    const made = await s.enqueue();
    const first = await s.attempt(made.id);

    // One text at the first attempt, and the row is still live for the voice.
    expect(s.texts).toHaveLength(1);
    expect(s.texts[0]).toMatchObject({ id: made.id, taskId: "t-1", text: "done" });
    expect(await s.row(made.id)).toMatchObject({
      status: "pending",
      telegramSentAt: AFTERNOON,
      attemptCount: 1,
      initiator: "proactive_timer",
    });
    expect(first.sleep).toEqual({
      until: AFTERNOON + 15 * MINUTE,
      checkpoint: { phase: "attempt", attempt: 1 },
    });

    // 15 minutes later the owner is back: the row is spoken, and nothing is texted again.
    here = true;
    s.setAt(AFTERNOON + 15 * MINUTE);
    const second = await s.attempt(made.id, 1);
    expect(s.batches).toHaveLength(1);
    expect(s.batches[0]![0]).toMatchObject({ id: made.id });
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });
    expect(s.texts).toHaveLength(1);
    expect(second.terminal).toEqual({ status: "completed", result: null });
  } finally {
    await s.close();
  }
});

test("a reminder whose owner is away is texted at once", async () => {
  const s = await setup({ presence: absent });
  try {
    const made = await s.enqueue({
      kind: "reminder",
      taskId: "reminder:r-1",
      text: "Reminder: call mom",
    });
    await s.attempt(made.id);

    expect(s.batches).toEqual([]);
    expect(s.texts).toHaveLength(1);
    expect(s.texts[0]).toMatchObject({
      kind: "reminder",
      taskId: "reminder:r-1",
      text: "Reminder: call mom",
    });
    expect(await s.row(made.id)).toMatchObject({ status: "pending", telegramSentAt: AFTERNOON });
  } finally {
    await s.close();
  }
});

test("a row texted at the first attempt is not texted again, and the last attempt escalates nothing", async () => {
  const s = await setup({ presence: absent });
  try {
    const made = await s.enqueue();

    await s.attempt(made.id);
    s.setAt(AFTERNOON + 15 * MINUTE);
    await s.attempt(made.id, 1);
    s.setAt(AFTERNOON + 45 * MINUTE);
    await s.attempt(made.id, 2);
    s.setAt(AFTERNOON + 105 * MINUTE);
    const last = await s.attempt(made.id, 3);

    // Exactly one text over the four attempts, and the contact still ends for good.
    expect(s.texts).toHaveLength(1);
    expect(s.exhausted).toHaveLength(1);
    expect(last.terminal).toEqual({ status: "completed", result: null });

    // The row is not escalated, so the owner is never told it did not reach them.
    expect(await s.row(made.id)).toMatchObject({
      status: "pending",
      attemptCount: 4,
      telegramSentAt: AFTERNOON,
    });
    expect(await s.notifier.list("escalated")).toEqual([]);
  } finally {
    await s.close();
  }
});

test("a completed row at 23:10 is not texted, and it goes at 8:00 when the owner is still away", async () => {
  const s = await setup({ at: NIGHT, presence: absent });
  try {
    const made = await s.enqueue();

    // The quiet branch comes first: nothing is spoken and nothing is sent at night.
    const night = await s.attempt(made.id);
    expect(night.sleep).toEqual({
      until: MORNING,
      checkpoint: { phase: "attempt", attempt: 0 },
    });
    expect(s.texts).toEqual([]);
    expect(await s.row(made.id)).toMatchObject({ status: "queued_quiet", initiator: "quiet_queue" });

    // 8:00 releases the row; the owner is away, so it goes to the phone.
    s.setAt(MORNING);
    await s.attempt(made.id);
    expect(s.texts).toHaveLength(1);
    expect(s.texts[0]).toMatchObject({ id: made.id });
    expect(await s.row(made.id)).toMatchObject({ status: "pending", telegramSentAt: MORNING });
  } finally {
    await s.close();
  }
});

test("an approval sent at creation is not texted a second time", async () => {
  const s = await setup({ presence: absent });
  try {
    const made = await s.enqueue({ kind: "approval_needed", requestId: "req-1" });
    // `escalateApproval` sent it as soon as the row was enqueued, before any attempt.
    await s.notifier.markTextSent(made.id, AFTERNOON);

    await s.attempt(made.id);
    s.setAt(AFTERNOON + 15 * MINUTE);
    await s.attempt(made.id, 1);

    expect(s.texts).toEqual([]);
    expect(await s.row(made.id)).toMatchObject({ status: "pending", telegramSentAt: AFTERNOON });
  } finally {
    await s.close();
  }
});

test("without a configured bot the away attempts are unchanged: no text, four attempts, no escalation", async () => {
  const s = await setup({ presence: absent, telegram: false });
  try {
    const made = await s.enqueue();

    await s.attempt(made.id);
    s.setAt(AFTERNOON + 15 * MINUTE);
    await s.attempt(made.id, 1);
    s.setAt(AFTERNOON + 45 * MINUTE);
    await s.attempt(made.id, 2);
    s.setAt(AFTERNOON + 105 * MINUTE);
    await s.attempt(made.id, 3);

    expect(s.texts).toEqual([]);
    expect(s.batches).toEqual([]);
    expect(s.exhausted).toHaveLength(1);
    expect(await s.row(made.id)).toMatchObject({ status: "pending", attemptCount: 4 });
    expect((await s.row(made.id))?.telegramSentAt).toBeUndefined();
  } finally {
    await s.close();
  }
});
