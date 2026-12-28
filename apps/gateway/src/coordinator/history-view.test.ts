// Purpose: peekHistory shows history()'s window and whether the head will move without moving it; protectedBoundary keeps whole recent turns; commitVersionedSummary writes only on an unchanged snapshot (k-history-view-1).
import { afterEach, expect, test } from "bun:test";
import { openDb, type OpenedDb } from "../db/open";
import { commitVersionedSummary, digestHistoryRange, protectedBoundary, readPendingRows } from "./history-view";
import { createJournal, type Conv, type JournalEvent } from "./journal";

const opened: OpenedDb[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

async function setup() {
  const db = await openDb(":memory:");
  opened.push(db);
  return { db, journal: createJournal(db.database, () => 1000) };
}

const seqsOf = (events: JournalEvent[]): number[] => events.map((event) => event.seq);

test("peekHistory matches history without moving the head, and wouldReanchor turns true exactly when the anchored window overflows", async () => {
  const { journal } = await setup();
  const seqs: number[] = [];
  const row = (index: number) => ({ kind: "owner_said" as const, conv: "device" as Conv, payload: { text: String(index).padStart(2, "0").padEnd(30, "x") } });
  seqs.push(await journal.add(row(0)));
  // No head yet: repeated peeks set none.
  expect((await journal.peekHistory("device", 400)).anchor).toBeUndefined();
  expect((await journal.peekHistory("device", 400)).anchor).toBeUndefined();
  for (let index = 1; index < 20; index += 1) {
    const peek = await journal.peekHistory("device", 400);
    const history = await journal.history("device", 400);
    expect(seqsOf(peek.events)).toEqual(seqsOf(history));
    seqs.push(await journal.add(row(index)));
  }
  // Rows 1-13 fit 400 with the head on row 1 (journal.test.ts); start a fresh journal to replay that.
  const second = await setup();
  const fresh: number[] = [];
  for (let index = 0; index < 13; index += 1) {
    fresh.push(await second.journal.add(row(index)));
    await second.journal.history("device", 400);
  }
  const before = await second.journal.peekHistory("device", 400);
  expect(before.anchor).toBe(fresh[0]!);
  expect(before.wouldReanchor).toBe(false);
  expect(before.verbatimChars).toBe(390);
  fresh.push(await second.journal.add(row(13)));
  const overflow = await second.journal.peekHistory("device", 400);
  expect(overflow.wouldReanchor).toBe(true);
  expect(overflow.anchor).toBe(fresh[0]!);
  // Peeking did not move the head: a second peek still reports the old head.
  expect((await second.journal.peekHistory("device", 400)).anchor).toBe(fresh[0]!);
  const moved = await second.journal.history("device", 400);
  expect(seqsOf(overflow.events)).toEqual(seqsOf(moved));
  expect(moved[0]!.seq).toBe(fresh[4]!);
  const after = await second.journal.peekHistory("device", 400);
  expect(after.anchor).toBe(fresh[4]!);
  expect(after.wouldReanchor).toBe(false);
});

test("oldestVisibleVerbatimSeq stays on the first verbatim row when the summary's seq is above every verbatim row", async () => {
  const { db, journal } = await setup();
  const l1 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "one" } });
  const l2 = await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "two" } });
  const l3 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "three" } });
  const l4 = await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "four" } });
  const pending = await readPendingRows(db.database, "telegram");
  expect(seqsOf(pending.rows)).toEqual([l1, l2, l3, l4]);
  const result = await commitVersionedSummary({
    database: db.database,
    conv: "telegram",
    summaryText: "one and two",
    through: l2,
    expected: { resetSeq: 0, rangeDigest: await digestHistoryRange(db.database, "telegram", 0, l2), maxThrough: l2 },
  });
  expect(result).toMatchObject({ ok: true, covered: 2, following: 2 });
  const view = await journal.peekHistory("telegram", 1000);
  expect(view.summarySeq).toBeGreaterThan(l4);
  expect(view.through).toBe(l2);
  expect(view.floor).toBe(l2);
  expect(view.oldestVisibleVerbatimSeq).toBe(l3);
  expect(view.newestVisibleVerbatimSeq).toBe(l4);
  expect(seqsOf(view.verbatim)).toEqual([l3, l4]);
  expect(view.events[0]!.kind).toBe("summary");
  expect(view.remainingBudget).toBe(1000 - "one and two".length);
  expect(view.verbatimChars).toBe("threefour".length);
});

test("protectedBoundary keeps the last complete turns whole and returns no maxThrough when every row is protected", async () => {
  const row = (seq: number, kind: JournalEvent["kind"], text: string): JournalEvent =>
    ({ seq, at: 0, kind, conv: "chat", task: null, payload: kind === "agent_said" ? { full: text } : { text } });
  const rows: JournalEvent[] = [];
  for (let turn = 0; turn < 6; turn += 1) {
    rows.push(row(turn * 10 + 1, "owner_said", "q".repeat(10)));
    rows.push(row(turn * 10 + 2, "agent_said", "a".repeat(10)));
  }
  // Four turns by count: turns 3-6 stay, the boundary is turn 2's reply.
  expect(protectedBoundary(rows, { minRecentTurns: 4, minRecentChars: 0 })).toEqual({
    maxThrough: 12, protectedFromSeq: 21, protectedChars: 80, compactableChars: 40, compactableLines: 4,
  });
  // 85 characters reach into turn 2, so turn 2 stays whole: its question is never split from its reply.
  expect(protectedBoundary(rows, { minRecentTurns: 1, minRecentChars: 85 })).toMatchObject({ maxThrough: 2, protectedFromSeq: 11, protectedChars: 100 });
  // A reply in two rows stays with its question.
  const split = [...rows, row(53, "agent_said", "more")];
  expect(protectedBoundary(split, { minRecentTurns: 1, minRecentChars: 0 })).toMatchObject({ maxThrough: 42, protectedFromSeq: 51, protectedChars: 24 });
  // The default thresholds (4 turns, 12,800 characters) cover all six short turns.
  const all = protectedBoundary(rows);
  expect(all.maxThrough).toBeUndefined();
  expect(all).toMatchObject({ protectedFromSeq: 1, protectedChars: 120, compactableChars: 0, compactableLines: 0 });
  expect(protectedBoundary([])).toEqual({ protectedChars: 0, compactableChars: 0, compactableLines: 0 });
});

test("commitVersionedSummary writes on a matching snapshot and refuses a stale summary or reset, another conversation's seq, a seq past maxThrough and a heard() rewrite", async () => {
  const { db, journal } = await setup();
  const database = db.database;
  const q1 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "q1" } });
  const a1 = await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "a1 long reply", reply_to: q1 } });
  const chatSeq = await journal.add({ kind: "owner_said", conv: "chat", payload: { text: "elsewhere" } });
  const q2 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "q2" } });
  await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "a2" } });
  const snapshot = async (through: number, maxThrough = through) => {
    const pending = await readPendingRows(database, "telegram");
    return { resetSeq: pending.reset, ...(pending.summarySeq === undefined ? {} : { previousSummarySeq: pending.summarySeq }), rangeDigest: await digestHistoryRange(database, "telegram", pending.floor, through), maxThrough };
  };
  const commit = (through: number, expected: Awaited<ReturnType<typeof snapshot>>, summaryText = "summary") =>
    commitVersionedSummary({ database, conv: "telegram", summaryText, through, expected, now: () => 2000 });
  const summaries = async () => (await database.all<{ seq: number }>("SELECT seq FROM ha_events WHERE kind = 'summary'")).length;

  // Another conversation's seq and a seq past maxThrough are refused.
  expect(await commit(chatSeq, await snapshot(chatSeq))).toEqual({ ok: false, reason: `#${chatSeq} is not a history line of telegram` });
  expect((await commit(q2, await snapshot(q2, a1))).ok).toBe(false);
  expect(await commit(a1, await snapshot(a1), "x".repeat(3001))).toMatchObject({ ok: false });
  expect(await commit(a1, await snapshot(a1), "  ")).toMatchObject({ ok: false });

  // A heard() rewrite of a covered reply changes the digest.
  const stale = await snapshot(a1);
  await journal.heard("telegram", q1, "a1");
  expect(await commit(a1, stale)).toEqual({ ok: false, reason: "a covered line changed after the snapshot" });
  expect(await summaries()).toBe(0);

  // A matching snapshot writes.
  const good = await snapshot(a1);
  const first = await commit(a1, good);
  expect(first).toMatchObject({ ok: true, covered: 2, following: 2 });

  // The same snapshot again is stale: a summary landed after it.
  expect(await commit(q2, { ...good, rangeDigest: await digestHistoryRange(database, "telegram", 0, q2), maxThrough: q2 })).toEqual({ ok: false, reason: "another summary landed after the snapshot" });
  // A through not above the new floor is refused.
  expect((await commit(a1, await snapshot(a1))).ok).toBe(false);

  // A reset after the snapshot is refused.
  const beforeReset = await snapshot(q2);
  await journal.add({ kind: "reset", conv: "telegram", payload: {} });
  expect((await commit(q2, beforeReset)) as { ok: false; reason: string }).toMatchObject({ ok: false, reason: expect.stringContaining("reset moved") });
  expect(await summaries()).toBe(1);
});
