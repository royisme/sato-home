// Purpose: the idle host job (k-idle-1) writes one `self_input` row to `self` once per quiet period when an owner conversation has been quiet for two hours with more unsummarized characters than the history budget (k-histsize-1).
import { afterEach, expect, test } from "bun:test";
import { BRAIN_HISTORY_CHARS, VOICE_HISTORY_CHARS } from "../controller/context";
import { createJournal, type Conv } from "../coordinator/journal";
import { openDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import type { Notification } from "../types";
import type { ContextUse } from "../controller/turn";
import { IDLE_MS, idleInput, idleJobOf, outsideLines } from "./idle-note";
import { localStamp } from "./wake";

const ZONE = "America/Toronto";
const QUIET = { start: "23:00", end: "08:00", timeZone: ZONE };
const BASE = new Date(2026, 10, 13, 21, 0).getTime();

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const rig = async () => {
  const db = await openDb(":memory:");
  cleanup.push(() => db.close());
  const clock = { now: BASE };
  const journal = createJournal(db.database, () => clock.now);
  const notifier = createNotifier({ database: db.database, now: () => clock.now, quiet: QUIET });
  const announced: Notification[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const makeJob = (contextOf?: (conv: Conv) => ContextUse | undefined) =>
    idleJobOf({
      ...(contextOf === undefined ? {} : { contextOf }),
      database: db.database,
      notifier,
      announce: (row) => { announced.push(row); },
      timeZone: ZONE,
      onStage: (stage, fields) => { stages.push({ stage, ...(fields === undefined ? {} : { fields }) }); },
    });

  const say = async (conv: Conv, text: string, at = clock.now) => {
    clock.now = at;
    const seq = await journal.add({ kind: "owner_said", conv, payload: { text } });
    return { seq, at };
  };
  const summarize = (conv: Conv, through: number, at = clock.now) => {
    clock.now = at;
    return journal.add({ kind: "summary", conv, payload: { text: "earlier summary", through } });
  };
  const allRows = () => notifier.list();

  return { db, clock, journal, notifier, announced, stages, makeJob, say, summarize, allRows };
};

// The counts below are written from the threshold since k-histsize-1 moved it from 6000 to the whole budget.
test("the note states the budget it is given, and idleInput matches 3b verbatim with and without a summary", async () => {
  expect(IDLE_MS).toBe(2 * 60 * 60 * 1000);

  const s = await rig();
  const old = await s.say("page", "old line", BASE);
  await s.summarize("page", old.seq, BASE + 1000);
  const p1 = await s.say("page", "a".repeat(BRAIN_HISTORY_CHARS / 2), BASE + 2000);
  const p2 = await s.say("page", "b".repeat(BRAIN_HISTORY_CHARS / 2 + 1), BASE + 3000);
  const withSummaryPending = await s.journal.pending("page");
  const now = BASE + 3000 + IDLE_MS;

  expect(idleInput("page", withSummaryPending, now, ZONE, BRAIN_HISTORY_CHARS)).toBe(
    `[idle] Your conversation page has had no line since ${localStamp(p2.at, ZONE)}; now ${localStamp(now, ZONE)}. After its summary, which reaches line #${old.seq}, it holds 2 lines, ${BRAIN_HISTORY_CHARS + 1} characters, from line #${p1.seq} to line #${p2.seq}. A turn of page carries its summary and then the newest lines after it, at most ${BRAIN_HISTORY_CHARS} characters in all. The owner did not ask for anything.`,
  );

  const t1 = await s.say("telegram", "c".repeat(BRAIN_HISTORY_CHARS / 2), BASE + 4000);
  const t2 = await s.say("telegram", "d".repeat(BRAIN_HISTORY_CHARS / 2 + 1), BASE + 5000);
  const noSummaryPending = await s.journal.pending("telegram");
  const now2 = BASE + 5000 + IDLE_MS;

  expect(idleInput("telegram", noSummaryPending, now2, ZONE, BRAIN_HISTORY_CHARS)).toBe(
    `[idle] Your conversation telegram has had no line since ${localStamp(t2.at, ZONE)}; now ${localStamp(now2, ZONE)}. It has no summary and holds 2 lines, ${BRAIN_HISTORY_CHARS + 1} characters, from line #${t1.seq} to line #${t2.seq}. A turn of telegram carries its newest lines, at most ${BRAIN_HISTORY_CHARS} characters. The owner did not ask for anything.`,
  );
});

// The counts below are written from the threshold since k-histsize-1 moved it from 6000 to the whole budget.
test("writes one self_input wake row for an owner conversation quiet 2h with BRAIN_HISTORY_CHARS + 1 unsummarized chars", async () => {
  const s = await rig();
  const l1 = await s.say("telegram", "a".repeat(BRAIN_HISTORY_CHARS / 2), BASE);
  const l2 = await s.say("telegram", "b".repeat(BRAIN_HISTORY_CHARS / 2 + 1), BASE + 60_000);
  const now = BASE + 60_000 + IDLE_MS; // 23:01 local time (inside quiet hours)
  s.clock.now = now;

  await s.makeJob().run(now);

  const rows = await s.allRows();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    taskId: "self:idle:telegram",
    kind: "self_input",
    conv: "self",
    via: "wake",
    status: "pending",
  });
  const text = rows[0]!.kind === "self_input" ? rows[0]!.text : "";
  expect(text).toBe(
    `[idle] Your conversation telegram has had no line since ${localStamp(l2.at, ZONE)}; now ${localStamp(now, ZONE)}. It has no summary and holds 2 lines, ${BRAIN_HISTORY_CHARS + 1} characters, from line #${l1.seq} to line #${l2.seq}. A turn of telegram carries its newest lines, at most ${BRAIN_HISTORY_CHARS} characters. Lines #${l1.seq} to #${l1.seq}, ${BRAIN_HISTORY_CHARS / 2} characters, are in no turn of telegram now. compact_conversation writes a summary so those earlier lines stay represented in turns. The owner did not ask for anything.`,
  );
  expect(s.announced).toHaveLength(1);
  expect(s.announced[0]!.id).toBe(rows[0]!.id);
  expect(s.stages).toEqual([{ stage: "idle_note", fields: { conv: "telegram", lines: 2, chars: BRAIN_HISTORY_CHARS + 1, last: l2.seq } }]);
  expect(await s.db.database.get("SELECT seq FROM ha_idle WHERE conv = 'telegram'")).toEqual({ seq: l2.seq });
});

// The counts below are written from the threshold since k-histsize-1 moved it from 6000 to the whole budget.
test("does not fire before 2 hours or with exactly BRAIN_HISTORY_CHARS pending characters", async () => {
  const s = await rig();
  await s.say("page", "x".repeat(BRAIN_HISTORY_CHARS + 1), BASE);
  await s.say("device", "y".repeat(BRAIN_HISTORY_CHARS), BASE);
  // Self itself is never scanned as an idle owner conversation.
  await s.say("self", "z".repeat(BRAIN_HISTORY_CHARS + 1000), BASE);

  const tooSoon = BASE + IDLE_MS - 60_000;
  s.clock.now = tooSoon;
  await s.makeJob().run(tooSoon);
  expect(await s.allRows()).toHaveLength(0);

  // At 2 hours, device holds exactly the threshold of chars so it stays quiet while page (one over) fires.
  const atTwoHours = BASE + IDLE_MS;
  s.clock.now = atTwoHours;
  await s.makeJob().run(atTwoHours);
  const rows = await s.allRows();
  expect(rows.map((row) => row.taskId)).toEqual(["self:idle:page"]);
});

// The counts below are written from the threshold since k-histsize-1 moved it from 6000 to the whole budget.
test("skips duplicate runs and restarts on the same seq, and fires again after a new line sits 2h", async () => {
  const s = await rig();
  const job = s.makeJob();
  const l1 = await s.say("telegram", "a".repeat(BRAIN_HISTORY_CHARS + 1), BASE);

  const firstFire = BASE + IDLE_MS;
  s.clock.now = firstFire;
  await job.run(firstFire);
  await job.run(firstFire + 30_000);
  // A fresh job instance simulates a gateway restart with the same database.
  await s.makeJob().run(firstFire + 60_000);

  const afterFirst = await s.allRows();
  expect(afterFirst).toHaveLength(1);
  expect(s.announced).toHaveLength(1);

  // Acknowledge the first notice, then add one more line and wait another two hours.
  await s.db.database.run("UPDATE ha_notifications SET status = 'acknowledged' WHERE id = ?", afterFirst[0]!.id);
  const l2 = await s.say("telegram", "b".repeat(100), firstFire + 120_000);
  const secondFire = l2.at + IDLE_MS;
  s.clock.now = secondFire;
  await s.makeJob().run(secondFire);

  const afterSecond = await s.allRows();
  expect(afterSecond).toHaveLength(2);
  expect(afterSecond[1]!.kind === "self_input" ? afterSecond[1]!.text : "").toContain(`from line #${l1.seq} to line #${l2.seq}.`);
  expect(await s.db.database.get("SELECT seq FROM ha_idle WHERE conv = 'telegram'")).toEqual({ seq: l2.seq });
});

// The counts below are written from the threshold since k-histsize-1 moved it from 6000 to the whole budget.
test("an idle chat produces a self input naming the main text conversation", async () => {
  const s = await rig();
  const line = await s.say("chat", "x".repeat(BRAIN_HISTORY_CHARS + 1));
  await s.makeJob().run(line.at + IDLE_MS);

  expect(await s.allRows()).toMatchObject([{ taskId: "self:idle:chat", conv: "self", kind: "self_input" }]);
  expect(s.announced).toHaveLength(1);
  expect(s.announced[0]?.text).toStartWith("[idle] Your conversation chat ");
});

test("does not fire when a summary already covers all lines", async () => {
  const s = await rig();
  const line = await s.say("device", "a".repeat(BRAIN_HISTORY_CHARS + 1000), BASE);
  await s.summarize("device", line.seq, BASE + 1000);

  const later = BASE + IDLE_MS + 60_000;
  s.clock.now = later;
  await s.makeJob().run(later);

  expect(await s.allRows()).toHaveLength(0);
  expect(s.announced).toHaveLength(0);
});

test("device waits for the brain's budget, then fires above it like telegram (k-mouthswitch-1)", async () => {
  const s = await rig();
  await s.say("device", "d".repeat(VOICE_HISTORY_CHARS + 1), BASE);
  await s.say("telegram", "t".repeat(VOICE_HISTORY_CHARS + 1), BASE);
  await s.makeJob().run(BASE + IDLE_MS);
  expect(await s.allRows()).toEqual([]);

  const line = await s.say("device", "d".repeat(BRAIN_HISTORY_CHARS - VOICE_HISTORY_CHARS), BASE + IDLE_MS);
  await s.say("telegram", "t".repeat(BRAIN_HISTORY_CHARS - VOICE_HISTORY_CHARS), line.at);
  s.clock.now = line.at + IDLE_MS;
  await s.makeJob().run(s.clock.now);

  const rows = await s.allRows();
  expect(rows.map((row) => row.taskId)).toEqual(["self:idle:device", "self:idle:telegram"]);
  for (const row of rows) {
    const text = row.kind === "self_input" ? row.text : "";
    expect(text).toContain("at most 64000 characters. Lines #");
    expect(text.endsWith("are in no turn of " + (row.taskId === "self:idle:device" ? "device" : "telegram") + " now. compact_conversation writes a summary so those earlier lines stay represented in turns. The owner did not ask for anything.")).toBe(true);
  }
});

// The counts below are written from the threshold since k-histsize-1 moved it from 6000 to the whole budget.
test("keeps two due conversations as two separate live rows without merging", async () => {
  const s = await rig();
  await s.say("device", "d".repeat(BRAIN_HISTORY_CHARS + 200), BASE);
  await s.say("telegram", "t".repeat(BRAIN_HISTORY_CHARS + 400), BASE + 1000);

  const now = BASE + 1000 + IDLE_MS;
  s.clock.now = now;
  await s.makeJob().run(now);

  const rows = await s.allRows();
  expect(rows).toHaveLength(2);
  expect(rows.map((row) => row.taskId)).toEqual(["self:idle:device", "self:idle:telegram"]);
  expect(s.announced).toHaveLength(2);
});

test("outsideLines names the pending lines no window of the budget holds, after the summary's room, and none when all fit (k-idlefacts-1)", async () => {
  // Purpose: prove the in-no-turn range and characters come from the window rule (rows to the newest within budget minus summary text), never a guess.
  const s = await rig();
  const old = await s.say("page", "old", BASE);
  await s.summarize("page", old.seq, BASE + 1);
  const a = await s.say("page", "a".repeat(30), BASE + 2);
  const b = await s.say("page", "b".repeat(40), BASE + 3);
  const c = await s.say("page", "c".repeat(50), BASE + 4);
  // "earlier summary" is 15 characters, so a budget of 110 leaves 95: c (50) and b (40) fit, a does not.
  expect(await outsideLines(s.db.database, "page", 110)).toEqual({ first: a.seq, last: a.seq, chars: 30 });
  // A budget of 65 leaves 50: only c fits.
  expect(await outsideLines(s.db.database, "page", 65)).toEqual({ first: a.seq, last: b.seq, chars: 70 });
  expect(await outsideLines(s.db.database, "page", 200)).toBeUndefined();
  expect(c.seq).toBeGreaterThan(b.seq);
});

test("the note states the newest brain reading when contextOf has one and leaves it out when it has none (k-idlefacts-1)", async () => {
  // Purpose: prove the token sentence carries the provider's counts verbatim and a restart (no reading) drops it with no empty text.
  const use: ContextUse = { at: BASE, model: "p/m", window: 200_000, first: 30_000, used: 31_000, cache: { read: 24_000, write: 1_000, uncached: 5_000 }, parts: [], history: [] };
  const sentence = `Your newest brain turn of telegram, at ${localStamp(BASE, ZONE)} on p/m, used 31000 tokens of a 200000-token window; its first request read 24000 of 30000 prompt tokens from the provider's cache.`;
  const s = await rig();
  await s.say("telegram", "t".repeat(BRAIN_HISTORY_CHARS + 1), BASE);
  s.clock.now = BASE + IDLE_MS;
  await s.makeJob((conv) => (conv === "telegram" ? use : undefined)).run(s.clock.now);
  const [row] = await s.allRows();
  expect(row!.kind === "self_input" ? row!.text : "").toContain(`represented in turns. ${sentence} The owner did not ask for anything.`);

  const bare = await rig();
  await bare.say("telegram", "t".repeat(BRAIN_HISTORY_CHARS + 1), BASE);
  bare.clock.now = BASE + IDLE_MS;
  await bare.makeJob(() => undefined).run(bare.clock.now);
  const [plain] = await bare.allRows();
  expect(plain!.kind === "self_input" ? plain!.text : "").not.toContain("Your newest brain turn");
  // A window the catalog does not give is left out of the sentence.
  expect(idleInput("page", { through: undefined, first: 1, last: 1, lines: 1, chars: 1, lastAt: BASE }, BASE, ZONE, 10, { use: { ...use, window: undefined } }))
    .toContain("used 31000 tokens; its first request read");
});

test("a second note states the previous note's time and whether a summary came after it; a first note states neither (k-idlefacts-1)", async () => {
  // Purpose: prove the previous-note sentence reads ha_notifications and ha_events only, with and without a summary written after the note.
  const s = await rig();
  await s.say("telegram", "t".repeat(BRAIN_HISTORY_CHARS + 1), BASE);
  await s.say("page", "p".repeat(BRAIN_HISTORY_CHARS + 1), BASE);
  const first = BASE + IDLE_MS;
  s.clock.now = first;
  await s.makeJob().run(first);
  const firstRows = await s.allRows();
  expect(firstRows.every((row) => row.kind === "self_input" && !row.text.includes("previous idle note"))).toBe(true);

  const tLast = await s.say("telegram", "u".repeat(10), first + 60_000);
  await s.summarize("telegram", tLast.seq - 1, first + 120_000);
  await s.say("telegram", "v".repeat(BRAIN_HISTORY_CHARS + 1), first + 180_000);
  await s.say("page", "q".repeat(10), first + 180_000);
  const second = first + 180_000 + IDLE_MS;
  s.clock.now = second;
  await s.makeJob().run(second);
  const texts = Object.fromEntries((await s.allRows()).filter((row) => !firstRows.some((old) => old.id === row.id)).map((row) => [row.taskId, row.kind === "self_input" ? row.text : ""]));
  expect(texts["self:idle:telegram"]).toContain(`Your previous idle note about telegram came at ${localStamp(first, ZONE)}; a summary of it was written after that note.`);
  expect(texts["self:idle:page"]).toContain(`Your previous idle note about page came at ${localStamp(first, ZONE)}; no summary of it was written after that note.`);
});
