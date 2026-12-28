// Purpose: Plan B of the idle compaction (k-compactplanb-1) starts one silent turn in a quiet, overflowing owner conversation only after Plan A's idle note had no summary for COMPACT_PLAN_B_WAIT_MS, never while busy, and never twice per quiet period.
import { afterEach, expect, test } from "bun:test";
import { BRAIN_HISTORY_CHARS } from "../controller/context";
import { createJournal, type Conv } from "../coordinator/journal";
import { openDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import { COMPACT_PLAN_B_WAIT_MS, compactPlanBInput, idleCompactJobOf } from "./idle-compact";
import { IDLE_MS, idleJobOf } from "./idle-note";
import { localStamp } from "./wake";

const ZONE = "America/Toronto";
const QUIET = { start: "23:00", end: "08:00", timeZone: ZONE };
const BASE = new Date(2026, 10, 13, 12, 0).getTime();

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const rig = async (options: { fail?: boolean } = {}) => {
  const db = await openDb(":memory:");
  cleanup.push(() => db.close());
  const clock = { now: BASE };
  const journal = createJournal(db.database, () => clock.now);
  const notifier = createNotifier({ database: db.database, now: () => clock.now, quiet: QUIET });
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const onStage = (stage: string, fields?: Record<string, unknown>) => { stages.push({ stage, ...(fields === undefined ? {} : { fields }) }); };
  const busy = new Set<Conv>();
  const turns: { conv: Conv; input: string; signal: AbortSignal }[] = [];
  const job = idleCompactJobOf({
    database: db.database,
    timeZone: ZONE,
    onStage,
    isBusy: (conv) => busy.has(conv),
    runCompactTurn: async (conv, input, signal) => {
      turns.push({ conv, input, signal });
      if (options.fail === true) throw new Error("turn broke");
    },
  });
  const planA = idleJobOf({ database: db.database, notifier, announce: () => {}, timeZone: ZONE, onStage: () => {} });
  const say = (conv: Conv, text: string, at: number) => {
    clock.now = at;
    return journal.add({ kind: "owner_said", conv, payload: { text } });
  };
  /** Two lines over the budget on telegram, quiet for IDLE_MS, then Plan A's note; returns the note's time. */
  const overflowAndNote = async () => {
    await say("telegram", "a".repeat(BRAIN_HISTORY_CHARS / 2), BASE);
    await say("telegram", "b".repeat(BRAIN_HISTORY_CHARS / 2 + 1), BASE + 1000);
    const noteAt = BASE + 1000 + IDLE_MS;
    clock.now = noteAt;
    await planA.run(noteAt);
    return noteAt;
  };
  const tick = async (now: number) => {
    clock.now = now;
    await job.run(now);
    await flush();
  };
  return { db, clock, journal, stages, busy, turns, say, overflowAndNote, tick };
};

test("fires once with factual input when quiet, over budget and Plan A had no summary for the wait", async () => {
  const s = await rig();
  const noteAt = await s.overflowAndNote();
  const now = noteAt + COMPACT_PLAN_B_WAIT_MS;
  await s.tick(now);
  expect(s.turns).toHaveLength(1);
  const pending = await s.journal.pending("telegram");
  const input = s.turns[0]!.input;
  expect(s.turns[0]!.conv).toBe("telegram");
  expect(input).toBe(compactPlanBInput("telegram", pending, now, ZONE, BRAIN_HISTORY_CHARS));
  expect(input).toBe(
    `[idle-compact] Your conversation telegram has had no line since ${localStamp(BASE + 1000, ZONE)}; now ${localStamp(now, ZONE)}. It has no summary and holds 2 lines, ${BRAIN_HISTORY_CHARS + 1} characters, from line #${pending.first} to line #${pending.last}. A turn of telegram carries at most ${BRAIN_HISTORY_CHARS} characters of its lines. The earlier idle note about telegram in self was not followed by a summary. This turn runs in telegram's own context and is silent: nothing it says is sent to the owner. compact_conversation is available. The owner did not ask for anything.`,
  );
  // Zero advice (K3): no directive wording.
  expect(input).not.toMatch(/\b(should|must|please|consider|recommend)\b/i);
  expect(s.stages).toEqual([{ stage: "idle_compact_triggered", fields: { conv: "telegram", last: pending.last, lines: 2, chars: BRAIN_HISTORY_CHARS + 1 } }]);
  // A repeat tick in the same quiet period does nothing.
  await s.tick(now + 60_000);
  expect(s.turns).toHaveLength(1);
});

test("skips before COMPACT_PLAN_B_WAIT_MS has passed since the Plan A note", async () => {
  const s = await rig();
  const noteAt = await s.overflowAndNote();
  await s.tick(noteAt + COMPACT_PLAN_B_WAIT_MS - 1);
  expect(s.turns).toHaveLength(0);
});

test("skips when no Plan A note exists", async () => {
  const s = await rig();
  await s.say("telegram", "a".repeat(BRAIN_HISTORY_CHARS + 1), BASE);
  await s.tick(BASE + IDLE_MS + COMPACT_PLAN_B_WAIT_MS);
  expect(s.turns).toHaveLength(0);
});

test("skips when a summary was written after the Plan A note", async () => {
  const s = await rig();
  const noteAt = await s.overflowAndNote();
  const pending = await s.journal.pending("telegram");
  s.clock.now = noteAt + 1000;
  await s.journal.add({ kind: "summary", conv: "telegram", payload: { text: "summary", through: pending.last } });
  await s.tick(noteAt + COMPACT_PLAN_B_WAIT_MS);
  expect(s.turns).toHaveLength(0);
});

test("skips while the conversation is busy, and fires once it is idle", async () => {
  const s = await rig();
  const noteAt = await s.overflowAndNote();
  s.busy.add("telegram");
  await s.tick(noteAt + COMPACT_PLAN_B_WAIT_MS);
  expect(s.turns).toHaveLength(0);
  s.busy.delete("telegram");
  await s.tick(noteAt + COMPACT_PLAN_B_WAIT_MS + 30_000);
  expect(s.turns).toHaveLength(1);
});

test("skips when the unsummarized lines fit the budget or the conversation is not quiet", async () => {
  const s = await rig();
  await s.say("page", "short", BASE);
  await s.tick(BASE + IDLE_MS + COMPACT_PLAN_B_WAIT_MS);
  await s.say("chat", "c".repeat(BRAIN_HISTORY_CHARS + 1), BASE + IDLE_MS + COMPACT_PLAN_B_WAIT_MS);
  await s.tick(BASE + IDLE_MS + COMPACT_PLAN_B_WAIT_MS + 1000);
  expect(s.turns).toHaveLength(0);
});

test("a failed turn logs idle_compact_failed and the tick does not throw (E3)", async () => {
  const s = await rig({ fail: true });
  const noteAt = await s.overflowAndNote();
  await s.tick(noteAt + COMPACT_PLAN_B_WAIT_MS);
  expect(s.turns).toHaveLength(1);
  expect(s.stages.map((row) => row.stage)).toEqual(["idle_compact_triggered", "idle_compact_failed"]);
  expect(s.stages[1]!.fields).toMatchObject({ conv: "telegram", message: "turn broke" });
});

test("a new line in the conversation aborts the silent turn in flight", async () => {
  const db = await openDb(":memory:");
  cleanup.push(() => db.close());
  const clock = { now: BASE };
  const journal = createJournal(db.database, () => clock.now);
  const notifier = createNotifier({ database: db.database, now: () => clock.now, quiet: QUIET });
  let signal: AbortSignal | undefined;
  const job = idleCompactJobOf({
    database: db.database, timeZone: ZONE, onStage: () => {}, isBusy: () => false,
    runCompactTurn: (_conv, _input, given) => new Promise<void>((resolve) => { signal = given; given.addEventListener("abort", () => resolve()); }),
  });
  await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "a".repeat(BRAIN_HISTORY_CHARS + 1) } });
  clock.now = BASE + IDLE_MS;
  await idleJobOf({ database: db.database, notifier, announce: () => {}, timeZone: ZONE, onStage: () => {} }).run(clock.now);
  clock.now += COMPACT_PLAN_B_WAIT_MS;
  await job.run(clock.now);
  expect(signal?.aborted).toBe(false);
  clock.now += 1000;
  await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "back" } });
  await job.run(clock.now);
  expect(signal?.aborted).toBe(true);
});

test("a turn spanning several ticks with no owner line never cancels itself, and cancel aborts it at once (d-compact-isolation-1)", async () => {
  const db = await openDb(":memory:");
  cleanup.push(() => db.close());
  const clock = { now: BASE };
  const journal = createJournal(db.database, () => clock.now);
  const notifier = createNotifier({ database: db.database, now: () => clock.now, quiet: QUIET });
  let signal: AbortSignal | undefined;
  let started = 0;
  const job = idleCompactJobOf({
    database: db.database, timeZone: ZONE, onStage: () => {}, isBusy: () => false,
    runCompactTurn: (_conv, _input, given) => new Promise<void>((resolve) => { started += 1; signal = given; given.addEventListener("abort", () => resolve()); }),
  });
  await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "a".repeat(BRAIN_HISTORY_CHARS + 1) } });
  clock.now = BASE + IDLE_MS;
  await idleJobOf({ database: db.database, notifier, announce: () => {}, timeZone: ZONE, onStage: () => {} }).run(clock.now);
  clock.now += COMPACT_PLAN_B_WAIT_MS;
  await job.run(clock.now);
  for (const _ of [1, 2, 3]) {
    clock.now += 30_000;
    await job.run(clock.now);
  }
  expect(started).toBe(1);
  expect(signal?.aborted).toBe(false);
  job.cancel("page");
  expect(signal?.aborted).toBe(false);
  job.cancel("telegram");
  expect(signal?.aborted).toBe(true);
});
