// Tests `channels/telegram/telegram-sent.ts` against an in-memory SQLite database (k-tgreplyto-1):
// recording sent message ids, resolving tasks from own task / command rows / wake notification rows,
// and recording wake sends through the Telegram delivery port. No network, timer or model is used.
// Caller: `bun test`.

import { expect, test } from "bun:test";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { createJournal } from "../../coordinator/journal";
import { openDb } from "../../db/open";
import { createSentLog, findSentReply, sentTasks, telegramDeliveryPort } from "./telegram-sent";

async function insertTask(
  database: SqliteDatabase,
  id: string,
  title: string | null,
  objective = "fallback objective\nsecond line",
): Promise<void> {
  await database.run(
    "INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, title, created_at) VALUES (?, 'p', ?, ?, '[]', '[]', 'running', ?, 1)",
    id, `rk-${id}`, objective, title,
  );
}

async function insertNotification(database: SqliteDatabase, id: string, task: string): Promise<void> {
  await database.run(
    "INSERT INTO ha_notifications (id, task, revision, kind, priority, payload, created_at) VALUES (?, ?, 1, 'completed', 1, '{}', 1)",
    id, task,
  );
}

test("the sent log records one row per id, replaces on conflict, and returns undefined for missing ids", async () => {
  // Purpose: prove createSentLog stores one row per message id, updates via INSERT OR REPLACE, and omits absent tasks.
  const db = await openDb(":memory:");
  try {
    const sent = createSentLog(db.database);
    await sent.record([101, 102], 7, "t-1");
    await sent.record([103], 8);
    expect(await sent.find(101)).toEqual({ seq: 7, task: "t-1" });
    expect(await sent.find(102)).toEqual({ seq: 7, task: "t-1" });
    expect(await sent.find(103)).toEqual({ seq: 8 });
    expect(await sent.find(999)).toBeUndefined();

    // INSERT OR REPLACE updates an existing message_id cleanly.
    await sent.record([102], 9);
    expect(await sent.find(102)).toEqual({ seq: 9 });
  } finally {
    await db.close();
  }
});

test("sentTasks reads a row's own task, command rows of the seq, and a wake's notification rows distinctly in order", async () => {
  // Purpose: prove task lookup resolves own task first, then distinct command rows (<seq>:*) and wake payload.rows with titleOf.
  const db = await openDb(":memory:");
  try {
    await insertTask(db.database, "t-own", "Own card title");
    await insertTask(db.database, "t-cmd-1", null, "First line objective\nMore details");
    await insertTask(db.database, "t-cmd-2", "Command second");
    await insertTask(db.database, "t-other-seq", "Wrong seq");
    await insertTask(db.database, "t-wake-1", "Wake first");
    await insertTask(db.database, "t-wake-2", "Wake second");

    const journal = createJournal(db.database);
    const seq1 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "status?" } });
    // Prefix test: 10 vs 1 must not collide (`10:1` vs `1:1`).
    await journal.add({ kind: "command", conv: "telegram", task: "t-cmd-1", payload: { id: `${seq1}:1`, verb: "start", receipt: "applied", fact: "ok" } });
    await journal.add({ kind: "command", conv: "telegram", payload: { id: `${seq1}:2`, verb: "start", receipt: "refused", fact: "no" } });
    await journal.add({ kind: "command", conv: "telegram", task: "t-cmd-2", payload: { id: `${seq1}:3`, verb: "steer", receipt: "accepted", fact: "ok" } });
    await journal.add({ kind: "command", conv: "telegram", task: "t-cmd-1", payload: { id: `${seq1}:4`, verb: "cancel", receipt: "accepted", fact: "ok" } });
    await journal.add({ kind: "command", conv: "telegram", task: "t-other-seq", payload: { id: `${seq1}0:1`, verb: "start", receipt: "applied", fact: "ok" } });

    await insertNotification(db.database, "n-a", "t-wake-1");
    await insertNotification(db.database, "n-b", "t-wake-2");
    await insertNotification(db.database, "n-dup", "t-wake-1");
    await insertNotification(db.database, "n-rem", "reminder:r-1");
    const wakeSeq = await journal.add({
      kind: "wake",
      conv: "telegram",
      payload: { rows: ["n-b", "n-dup", "n-a", "n-rem", "n-missing"], text: "wake" },
    });
    await journal.add({ kind: "command", conv: "telegram", task: "t-cmd-2", payload: { id: `${wakeSeq}:1`, verb: "steer", receipt: "accepted", fact: "ok" } });

    expect(await sentTasks(db.database, { seq: seq1, task: "t-own" })).toEqual([
      { id: "t-own", title: "Own card title" },
    ]);
    expect(await sentTasks(db.database, { seq: seq1 })).toEqual([
      { id: "t-cmd-1", title: "First line objective" },
      { id: "t-cmd-2", title: "Command second" },
    ]);
    expect(await sentTasks(db.database, { seq: wakeSeq })).toEqual([
      { id: "t-cmd-2", title: "Command second" },
      { id: "t-wake-2", title: "Wake second" },
      { id: "t-wake-1", title: "Wake first" },
    ]);

    const sent = createSentLog(db.database);
    await sent.record([500], wakeSeq);
    expect(await findSentReply(db.database, 500)).toEqual({
      seq: wakeSeq,
      tasks: [
        { id: "t-cmd-2", title: "Command second" },
        { id: "t-wake-2", title: "Wake second" },
        { id: "t-wake-1", title: "Wake first" },
      ],
    });
  } finally {
    await db.close();
  }
});

test("the Telegram wake port records successful chunk ids against the wake seq and skips failed sends", async () => {
  // Purpose: prove telegramDeliveryPort records sent messageIds against meta.seq with no task and records nothing on failure.
  const db = await openDb(":memory:");
  try {
    const sent = createSentLog(db.database);
    let nextResult: { ok: true; messageIds: number[] } | { ok: false; reason: string } = { ok: true, messageIds: [41, 42] };
    const port = telegramDeliveryPort(
      () => ({ send: async () => nextResult }),
      sent,
    );
    expect(await port.send("done", { seq: 15 })).toMatchObject({ ok: true });
    expect(await sent.find(41)).toEqual({ seq: 15 });
    expect(await sent.find(42)).toEqual({ seq: 15 });

    nextResult = { ok: false, reason: "timeout" };
    expect(await port.send("retry", { seq: 16 })).toEqual({ ok: false, reason: "timeout" });
    expect(await db.database.all("SELECT * FROM ha_tg_sent WHERE seq = 16")).toEqual([]);
  } finally {
    await db.close();
  }
});

test("a wake row with a reminder or other placeholder id gives tasks = []", async () => {
  // Purpose: prove placeholder notification task ids (reminder:, note:, host:, verify:) not present in ha_tasks are dropped so tasks is [].
  const db = await openDb(":memory:");
  try {
    await insertNotification(db.database, "n-rem-only", "reminder:r-2");
    await insertNotification(db.database, "n-note-only", "note:page:c1");
    await insertNotification(db.database, "n-host-only", "host:dream");
    await insertNotification(db.database, "n-verify-only", "verify:check");
    const wakeSeq = await createJournal(db.database).add({
      kind: "wake",
      conv: "telegram",
      payload: { rows: ["n-rem-only", "n-note-only", "n-host-only", "n-verify-only"], text: "reminder" },
    });
    const sent = createSentLog(db.database);
    await sent.record([601], wakeSeq);
    expect(await findSentReply(db.database, 601)).toEqual({ seq: wakeSeq, tasks: [] });
  } finally {
    await db.close();
  }
});
