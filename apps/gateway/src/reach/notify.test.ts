// The durable notifier (`ha_notifications`, architecture 9 and 10): priority, one live row per task,
// expiry and the status machine, against an in-memory database and a pinned clock. Caller: `bun test`.

import { expect, test } from "bun:test";
import { openDb } from "../db/open";
import { createNotifier, type NewNotification } from "./notify";

const QUIET = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const DAY = 24 * 60 * 60 * 1000;

/** 14:00 EST, outside quiet hours. */
const AFTERNOON = Date.parse("2026-11-05T18:00:00Z");
/** 23:10 EST, ten minutes into quiet hours. */
const NIGHT = Date.parse("2026-11-06T04:10:00Z");
/** 08:00 EST exactly, the end of the night window. */
const MORNING = Date.parse("2026-11-06T13:00:00Z");

const setup = async () => {
  const db = await openDb(":memory:");
  let at = AFTERNOON;
  let next = 0;
  const notifier = createNotifier({ database: db.database, now: () => at, quiet: QUIET });
  // The caller names the row and its priority (architecture 9: failure and approval 1, completion 2).
  const enqueue = (over: Partial<NewNotification> = {}) => {
    next += 1;
    const kind = over.kind ?? "completed";
    return notifier.enqueue({
      id: `n-${next}`,
      taskId: "t-1",
      revision: 1,
      kind,
      priority: kind === "completed" ? 2 : 1,
      text: "done",
      ...over,
    });
  };
  return {
    notifier,
    enqueue,
    setAt(ms: number) {
      at = ms;
    },
  };
};

type Setup = Awaited<ReturnType<typeof setup>>;

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

// Purpose: a routine occurrence's metadata survives the write and the read (evo-c1), and a
// payload whose routine fields have the wrong types tells delivery nothing instead of half a meta.
test("a routine occurrence's metadata round-trips, and a malformed one is dropped", async () => {
  const s = await setup();
  const routine = { id: "rt-1", scheduledAt: AFTERNOON, revision: 2, sourceConv: "thread:id:7", sourceSeq: 42 };
  const made = await s.enqueue({ taskId: "routine:rt-1:1:1", kind: "self_input", via: "routine", routine });
  expect((await s.notifier.get(made.id))?.routine).toEqual(routine);
  expect((await s.notifier.list("pending"))[0]?.routine).toEqual(routine);

  await s.notifier.enqueue({
    id: "n-bad", taskId: "routine:bad", revision: 0, kind: "self_input", via: "routine",
    text: "bad meta", priority: 2, conv: "self",
    // A boundary: a payload written by anything else, read back as stored.
    routine: { id: 7, scheduledAt: "soon", revision: "2" } as unknown as typeof routine,
  });
  expect((await s.notifier.get("n-bad"))?.routine).toBeUndefined();
});

test("a daytime enqueue is pending, with the kind's priority and a day to live", async () => {
  const s = await setup();
  const made = await s.enqueue();
  const [row] = await s.notifier.list("pending");
  expect(row).toMatchObject({
    id: made.id,
    taskId: "t-1",
    revision: 1,
    kind: "completed",
    priority: 2,
    status: "pending",
    text: "done",
    attemptCount: 0,
  });
  expect(row.expiresAt).toBe(AFTERNOON + DAY);
});

test("failure and approval outrank completion, and a caller may say so itself", async () => {
  const s = await setup();
  await s.enqueue({ taskId: "t-1", kind: "failed" });
  await s.enqueue({ taskId: "t-2", kind: "approval_needed", requestId: "req-1" });
  await s.enqueue({ taskId: "t-3", kind: "completed", priority: 1 });
  expect((await s.notifier.list("pending")).map((row) => [row.kind, row.priority])).toEqual([
    ["failed", 1],
    ["approval_needed", 1],
    ["completed", 1],
  ]);
});

test("at night a completion queues but an approval stays pending", async () => {
  const s = await setup();
  s.setAt(NIGHT);
  const queued = await s.enqueue({ taskId: "t-1", text: "done at night" });
  const approval = await s.enqueue({
    taskId: "t-2",
    kind: "approval_needed",
    requestId: "req-1",
    text: "may I?",
  });
  expect(ids(await s.notifier.list("queued_quiet"))).toEqual([queued.id]);
  expect(ids(await s.notifier.list("pending"))).toEqual([approval.id]);
});

test("an approval expires at its request's deadline, or a day later without one", async () => {
  const s = await setup();
  s.setAt(NIGHT);
  const deadline = NIGHT + 2 * 60 * 60 * 1000;
  const given = await s.enqueue({ taskId: "t-1", kind: "approval_needed", expiresAt: deadline });
  const later = await s.enqueue({ taskId: "t-2", kind: "approval_needed" });
  const pending = await s.notifier.list("pending");
  expect(pending.find((row) => row.id === given.id)?.expiresAt).toBe(deadline);
  expect(pending.find((row) => row.id === later.id)?.expiresAt).toBe(NIGHT + DAY);
});

test("a newer result replaces the older row's payload and keeps the higher priority", async () => {
  const s = await setup();
  const first = await s.enqueue({ revision: 1, kind: "completed", text: "checks passed" });
  const second = await s.enqueue({ revision: 2, kind: "failed", text: "then the preview died" });
  const live = await s.notifier.list("pending");
  expect(live).toHaveLength(1);
  expect(live[0]).toMatchObject({
    id: second.id,
    revision: 2,
    kind: "failed",
    text: "then the preview died",
    priority: 2,
  });
  const [merged] = await s.notifier.list("merged");
  expect(merged).toMatchObject({ id: first.id, text: "checks passed", mergedInto: second.id });
});

test("when an enqueue merges two rows, the newer row keeps the larger hop (k-hop-1)", async () => {
  // Purpose: a merge never resets a chain's count, whichever side of it carried the larger one.
  const s = await setup();
  await s.enqueue({ revision: 1, kind: "completed", text: "the chain at 3", hop: 3 });
  const second = await s.enqueue({ revision: 2, kind: "failed", text: "still the chain" });
  expect(await s.notifier.list("pending")).toEqual([expect.objectContaining({ id: second.id, hop: 3 })]);
  const third = await s.enqueue({ revision: 3, kind: "failed", text: "the chain deepens", hop: 5 });
  expect(await s.notifier.list("pending")).toEqual([expect.objectContaining({ id: third.id, hop: 5 })]);
});

test("an approval and a completion of one task are two rows, in either order", async () => {
  const s = await setup();
  await s.enqueue({ taskId: "t-1", revision: 1, kind: "approval_needed", requestId: "req-1" });
  await s.enqueue({ taskId: "t-1", revision: 2, kind: "completed" });
  await s.enqueue({ taskId: "t-2", revision: 1, kind: "completed" });
  await s.enqueue({ taskId: "t-2", revision: 2, kind: "approval_needed", requestId: "req-2" });
  expect((await s.notifier.list("pending")).map((row) => [row.taskId, row.kind, row.status])).toEqual([
    ["t-1", "approval_needed", "pending"],
    ["t-1", "completed", "pending"],
    ["t-2", "completed", "pending"],
    ["t-2", "approval_needed", "pending"],
  ]);
  expect(await s.notifier.list("merged")).toEqual([]);
});

test("the night queue merges too, and an approval beside it is a separate row", async () => {
  const s = await setup();
  s.setAt(NIGHT);
  const first = await s.enqueue({ revision: 1, text: "first" });
  const second = await s.enqueue({ revision: 2, text: "second" });
  const approval = await s.enqueue({ taskId: "t-1", revision: 3, kind: "approval_needed" });
  expect(ids(await s.notifier.list("queued_quiet"))).toEqual([second.id]);
  expect(ids(await s.notifier.list("merged"))).toEqual([first.id]);
  expect(ids(await s.notifier.list("pending"))).toEqual([approval.id]);
});

// ---- s-ask-3: a question is its own row, and the night queue never holds it ----

test("a question merges only with a question, and an approval is a third row", async () => {
  const s = await setup();
  const first = await s.enqueue({ kind: "question", requestId: "req-1", text: "Which database?" });
  const second = await s.enqueue({ kind: "question", requestId: "req-2", text: "Which backend?" });
  const approval = await s.enqueue({ kind: "approval_needed", requestId: "req-3" });

  expect(await s.notifier.list("pending")).toHaveLength(2);
  expect(await s.notifier.list("merged")).toMatchObject([{ id: first.id, mergedInto: second.id }]);
  expect(ids(await s.notifier.list("pending"))).toEqual([second.id, approval.id]);
});

test("a question is not held by the night queue: its card went out at once", async () => {
  const s = await setup();
  s.setAt(NIGHT);
  const made = await s.enqueue({ kind: "question", requestId: "req-1" });
  expect(await s.notifier.list("queued_quiet")).toEqual([]);
  expect(await s.notifier.list("pending")).toMatchObject([{ id: made.id, kind: "question" }]);
});

test("an answered question's row is acknowledged by its request id", async () => {
  const s = await setup();
  const asked = await s.enqueue({ kind: "question", requestId: "req-1", text: "Which database?" });
  const other = await s.enqueue({ taskId: "t-2", kind: "question", requestId: "req-2" });

  await s.notifier.acknowledgeQuestion("req-1");
  expect(await s.notifier.list("acknowledged")).toMatchObject([{ id: asked.id }]);
  // Another question's row is untouched.
  expect(await s.notifier.list("pending")).toMatchObject([{ id: other.id }]);
});

test("speaking, waiting for an ack, acknowledged, and back to pending with one attempt more", async () => {
  const s = await setup();
  const made = await s.enqueue();
  await s.notifier.markSpeaking([made.id]);
  expect(ids(await s.notifier.list("speaking"))).toEqual([made.id]);
  await s.notifier.markWaitingAck([made.id]);
  expect(ids(await s.notifier.list("waiting_ack"))).toEqual([made.id]);
  await s.notifier.acknowledge(made.id);
  expect(ids(await s.notifier.list("acknowledged"))).toEqual([made.id]);

  const interrupted = await s.enqueue({ taskId: "t-2" });
  await s.notifier.returnPending([interrupted.id]);
  expect(await s.notifier.list("pending")).toEqual([
    expect.objectContaining({ id: interrupted.id, attemptCount: 1 }),
  ]);
  await s.notifier.returnPending([interrupted.id]);
  expect((await s.notifier.list("pending"))[0].attemptCount).toBe(2);

  // An empty batch is a no-op, not a syntax error.
  await s.notifier.markSpeaking([]);

  // A row that waited for an ack goes back to pending with one attempt more: no from-status guard.
  const timedOut = await s.enqueue({ taskId: "t-3" });
  await s.notifier.markWaitingAck([timedOut.id]);
  await s.notifier.returnPending([timedOut.id]);
  expect(await s.notifier.get(timedOut.id)).toMatchObject({ status: "pending", attemptCount: 1 });
});

test("invalidate expires the waiting rows of a task below the revision, pending or queued", async () => {
  const s = await setup();
  const approval = await s.enqueue({ revision: 1, kind: "approval_needed", requestId: "req-1" });
  const completion = await s.enqueue({ revision: 2, kind: "completed" });
  await s.notifier.invalidate("t-1", 2);
  expect(ids(await s.notifier.list("expired"))).toEqual([approval.id]);
  expect(ids(await s.notifier.list("pending"))).toEqual([completion.id]);

  s.setAt(NIGHT);
  const queued = await s.enqueue({ taskId: "t-2", revision: 1 });
  await s.notifier.invalidate("t-2", 5);
  expect(ids(await s.notifier.list("expired"))).toEqual([approval.id, queued.id]);
});

test("expireDue drops the rows whose deadline has passed, wherever they are", async () => {
  const s = await setup();
  const overdue = await s.enqueue({ taskId: "t-1", kind: "approval_needed", expiresAt: AFTERNOON - 1 });
  const playing = await s.enqueue({ taskId: "t-2" });
  await s.notifier.markSpeaking([playing.id]);
  await s.notifier.expireDue(AFTERNOON);
  expect(ids(await s.notifier.list("expired"))).toEqual([overdue.id]);
  expect(ids(await s.notifier.list("speaking"))).toEqual([playing.id]);

  // The day is over at the deadline itself, not a millisecond later.
  s.setAt(AFTERNOON + DAY);
  await s.notifier.expireDue(AFTERNOON + DAY);
  expect(ids(await s.notifier.list("expired"))).toEqual([overdue.id, playing.id]);
});

test("releaseQuiet waits for the end of the window and returns what it released", async () => {
  const s = await setup();
  s.setAt(NIGHT);
  const first = await s.enqueue({ taskId: "t-1" });
  const second = await s.enqueue({ taskId: "t-2" });
  const approval = await s.enqueue({ taskId: "t-3", kind: "approval_needed" });
  expect(await s.notifier.releaseQuiet(NIGHT)).toEqual([]);
  expect(ids(await s.notifier.list("queued_quiet"))).toEqual([first.id, second.id]);

  s.setAt(MORNING);
  const released = await s.notifier.releaseQuiet(MORNING);
  expect(released.map((row) => [row.id, row.status])).toEqual([
    [first.id, "pending"],
    [second.id, "pending"],
  ]);
  expect(ids(await s.notifier.list("pending"))).toEqual([first.id, second.id, approval.id]);
  expect(await s.notifier.list("queued_quiet")).toEqual([]);
});
