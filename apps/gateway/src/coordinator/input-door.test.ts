// Purpose: proves the input door writes one live `self_input` row of via `input` with the exact text, announces it, and refuses a bad name, an empty text or a text over 2000 characters with nothing written (k-input-1).
import { afterEach, expect, test } from "bun:test";
import { openDb, type OpenedDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import type { Notification } from "../types";
import { createInputDoor, INPUT_CHARS } from "./input-door";

/** 2026-11-13 14:05 UTC (a Friday). */
const AT = Date.parse("2026-11-13T14:05:00Z");
const opened: OpenedDb[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

async function setup() {
  const db = await openDb(":memory:");
  opened.push(db);
  const notifier = createNotifier({ database: db.database, now: () => AT, quiet: { start: "22:00", end: "08:00", timeZone: "UTC" } });
  const announced: Notification[] = [];
  const stages: [string, Record<string, unknown> | undefined][] = [];
  const door = createInputDoor({
    database: db.database,
    notifier, announce: (row) => { announced.push(row); }, now: () => AT, timeZone: "UTC",
    onStage: (stage, fields) => { stages.push([stage, fields]); },
  });
  const rows = () => db.database.all<{ id: string; task: string; kind: string; conv: string | null; payload: string }>("SELECT id, task, kind, conv, payload FROM ha_notifications");
  return { db, notifier, door, announced, stages, rows };
}

test("one post writes one live row of self with via input and the exact text, announces it once, and logs input_posted", async () => {
  const s = await setup();
  expect(await s.door.post("bedroom-sensor", "button 1 pressed")).toEqual({ ok: true, text: "applied: the input is queued for self." });
  const rows = await s.rows();
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  expect([row.conv, row.kind]).toEqual(["self", "self_input"]);
  expect(row.task.startsWith("input:")).toBe(true);
  const payload = JSON.parse(row.payload) as { via: string; text: string };
  expect(payload.via).toBe("input");
  expect(payload.text).toBe("[input bedroom-sensor] A program on this Mac sent this through `homeagent input`, Friday 2026-11-13 14:05:\nbutton 1 pressed");
  expect(s.announced.map((entry) => entry.id)).toEqual([row.id]);
  expect(s.stages).toEqual([["input_posted", { from: "bedroom-sensor", row: row.id, chars: 16 }]]);
});

test("two posts with the same from and text leave two live rows", async () => {
  const s = await setup();
  await s.door.post("a", "same");
  await s.door.post("a", "same");
  expect(await s.rows()).toHaveLength(2);
  expect(s.announced).toHaveLength(2);
});

test("each refusal gives its exact text and leaves no row, no announce and no stage", async () => {
  const s = await setup();
  const fromRefusal = 'refused: from must be 1 to 40 characters of a-z, 0-9, ".", "_" or "-", and start with a letter or a digit.';
  for (const from of ["", "Bedroom", "a b", "-x", "a".repeat(41)]) {
    expect(await s.door.post(from, "x")).toEqual({ ok: false, text: fromRefusal });
  }
  for (const text of ["", "   "]) expect(await s.door.post("a", text)).toEqual({ ok: false, text: "refused: text is empty." });
  expect(await s.door.post("a", "x".repeat(2001))).toEqual({ ok: false, text: "refused: text is 2001 characters; the most is 2000." });
  expect(await s.rows()).toEqual([]);
  expect(s.announced).toEqual([]);
  expect(s.stages).toEqual([]);
});

test("a from of 40 characters and a text of exactly 2000 characters are applied", async () => {
  const s = await setup();
  expect(INPUT_CHARS).toBe(2000);
  expect((await s.door.post("a".repeat(40), "x".repeat(2000))).ok).toBe(true);
  expect(await s.rows()).toHaveLength(1);
});

test("caller idempotency key deduplicates repeats in memory and across a new door instance on the same SQLite database", async () => {
  const s = await setup();
  expect((await s.door.post("sensor", "bad key", { key: "bad key!" })).ok).toBe(false);
  const first = await s.door.post("sensor", "door opened", { key: "evt:101" });
  expect(first).toEqual({ ok: true, text: "applied: the input is queued for self." });
  const duplicate = await s.door.post("sensor", "door opened", { key: "evt:101" });
  expect(duplicate).toEqual({ ok: true, deduplicated: true, text: "applied: duplicate input ignored." });

  const restarted = createInputDoor({
    database: s.db.database,
    notifier: s.notifier,
    announce: (row) => { s.announced.push(row); },
    now: () => AT,
    timeZone: "UTC",
    onStage: () => {},
  });
  const afterRestart = await restarted.post("sensor", "door opened", { key: "evt:101" });
  expect(afterRestart.deduplicated).toBe(true);
  expect(await s.rows()).toHaveLength(1);
});

test("settleMs coalesces rapid bursts from the same source into one self_input row and deduplicates keyed lines inside the window", async () => {
  const s = await setup();
  const a = await s.door.post("inbox-tap", "File A saved", { key: "file:a:1", settleMs: 10_000 });
  const bDup = await s.door.post("inbox-tap", "File A saved", { key: "file:a:1", settleMs: 10_000 });
  const c = await s.door.post("inbox-tap", "File B saved", { key: "file:b:1", settleMs: 10_000 });
  expect(a.buffered).toBe(true);
  expect(bDup.deduplicated).toBe(true);
  expect(c.buffered).toBe(true);
  expect(await s.rows()).toHaveLength(0);

  await s.door.flush();
  const rows = await s.rows();
  expect(rows).toHaveLength(1);
  const payload = JSON.parse(rows[0]!.payload) as { text: string };
  expect(payload.text).toContain("File A saved\nFile B saved");
});
