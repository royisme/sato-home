// The self-wake job (k-wake-1, k-wake-2, k-self-1, k-wakefact-1, k-wakenext-1, k-wakedelta-1): one `self:wake`
// input row per deadline behind every general guard, honoring `set_next_wake` per `self` turn or
// counting the owner's period from the newest turn of `self`. Nothing calls a model.

import { afterEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_READ_CAP } from "../agent/memory";
import { createJournal, type Conv } from "../coordinator/journal";
import { createNextWake } from "../coordinator/next-wake";
import { createThreads } from "../coordinator/threads";
import { openDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import type { Presence } from "../reach/presence";
import type { Notification } from "../types";
import { localStamp, startInput, startJobOf, wakeInput, wakeJobOf, wakeNote } from "./wake";

const ZONE = "America/Toronto";
/** 2026-11-05 19:00Z is 14:00 in Toronto: outside quiet hours. */
const START = Date.parse("2026-11-05T19:00:00Z");
const MINUTE = 60 * 1000;
const QUIET = { start: "22:00", end: "08:00", timeZone: ZONE };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const reading = (present: boolean) => ({
  pageVisible: false, audioRunning: false, macIdleSeconds: undefined,
  recentSpeech: false, present, speaking: false,
});

/**
 * One job whose guards the test flips. `lastWakeAt` seeds the `ha_wake` row; `database` reuses an
 * open database, as a restarted gateway does. `rows` are the announced input rows.
 */
const rig = async (options: { everyMinutes?: number; lastWakeAt?: number; database?: Awaited<ReturnType<typeof openDb>> } = {}) => {
  const db = options.database ?? await openDb(":memory:");
  if (options.lastWakeAt !== undefined) {
    await db.database.run("INSERT INTO ha_wake (id, last_wake_at) VALUES (1, ?)", options.lastWakeAt);
  }
  const state = {
    everyMinutes: options.everyMinutes ?? 1,
    quiet: false,
    present: false,
  };
  const ownerSaid = (conv: Conv, at: number) =>
    createJournal(db.database, () => at).add({ kind: "owner_said", conv, payload: { text: "hi" } });
  const selfTrigger = (at: number, text = "[wake] turn") =>
    createJournal(db.database, () => at).add({ kind: "wake", conv: "self", payload: { text } });
  const chooseWake = (seq: number, at: number, args: { at?: string; minutes?: number; note?: string }) =>
    createNextWake({
      database: db.database,
      now: () => at,
      timeZone: ZONE,
      everyMinutes: () => state.everyMinutes,
    }).execute(
      args,
      { callId: `${seq}:1`, conversationId: createThreads(db.database).conversationId("self") } as unknown as ToolExecutionApi,
      BACKGROUND_CONTEXT,
    );
  const rows: Notification[] = [];
  const job = wakeJobOf({
    database: db.database,
    everyMinutes: () => state.everyMinutes,
    quiet: () => state.quiet,
    notifier: createNotifier({ database: db.database, now: () => START, quiet: QUIET }),
    announce: (row) => { rows.push(row); },
    input: (now, lastOwner, choice) =>
      wakeInput(now, ZONE, { label: (conv: string) => conv, lastOwner, present: state.present, choice, everyMinutes: state.everyMinutes }),
  });
  return { job, rows, state, db, ownerSaid, selfTrigger, chooseWake };
};

// Purpose: the wake job writes nothing while any general guard holds, one case per guard.
test("the wake job waits for every general guard", async () => {
  // The moment every case runs at; with no `ha_wake` row a 1-minute period has passed.
  const now = START + 60 * MINUTE;
  const holds: [name: string, hold: (s: Awaited<ReturnType<typeof rig>>) => Promise<void> | void][] = [
    ["everyMinutes is 0", (s) => { s.state.everyMinutes = 0; }],
    ["quiet hours", (s) => { s.state.quiet = true; }],
    ["the owner's last input is less than ten minutes old", (s) => s.ownerSaid("telegram", now - 5 * MINUTE)],
    ["the period since the last wake has not passed", (s) => { s.state.everyMinutes = 120; }],
  ];
  for (const [name, hold] of holds) {
    // The last wake was 30 minutes ago, so only the 120-minute case is still inside its period.
    const s = await rig({ lastWakeAt: now - 30 * MINUTE });
    await hold(s);
    await s.job.run(now);
    expect(s.rows, name).toEqual([]);
    expect(await s.db.database.all("SELECT id FROM ha_notifications"), name).toEqual([]);
  }
  // No guard holds: exactly one `self:wake` row, an input of `self`, and `ha_wake` is written.
  const free = await rig({ lastWakeAt: now - 30 * MINUTE });
  await free.job.run(now);
  expect(free.rows.map((row) => [row.taskId, row.kind, row.via, row.text])).toEqual([[
    "self:wake", "self_input", "wake", wakeInput(now, ZONE, { label: (conv: string) => conv, lastOwner: undefined, present: false, everyMinutes: 1 }),
  ]]);
  expect(await free.db.database.all("SELECT conv FROM ha_notifications")).toEqual([{ conv: "self" }]);
  expect(await free.db.database.get("SELECT last_wake_at FROM ha_wake WHERE id = 1")).toEqual({ last_wake_at: now });
});

// Purpose: an owner_said row 5 minutes old holds the wake, while one 11 minutes old does not and names its conversation.
test("an owner_said row 5 minutes old holds the wake, and one 11 minutes old does not", async () => {
  const now = START + 60 * MINUTE;
  const held = await rig();
  await held.ownerSaid("device", now - 5 * MINUTE);
  await held.job.run(now);
  expect(held.rows).toEqual([]);

  const allowed = await rig();
  await allowed.ownerSaid("telegram", now - 11 * MINUTE);
  await createJournal(allowed.db.database, () => now - MINUTE).add({
    kind: "agent_said",
    conv: "device",
    payload: { full: "later reply" },
  });
  await allowed.job.run(now);
  expect(allowed.rows).toHaveLength(1);
  expect(allowed.rows[0]!.text).toBe(
    wakeInput(now, ZONE, { label: (conv: string) => conv, lastOwner: { at: now - 11 * MINUTE, conv: "telegram" }, present: false, everyMinutes: 1 }),
  );
});

// Purpose: a new job on the same database (a restart) keeps the ten-minute hold from the journal.
test("a new job on the same database still holds the wake for an owner_said row 5 minutes old", async () => {
  const now = START + 60 * MINUTE;
  const before = await rig();
  await before.ownerSaid("telegram", now - 5 * MINUTE);
  const restarted = await rig({ database: before.db });
  await restarted.job.run(now);
  expect(restarted.rows).toEqual([]);
  expect(await restarted.db.database.all("SELECT id FROM ha_notifications")).toEqual([]);
});

// Purpose: with no choice, the owner's period counts from the newest turn of self (timer or task result).
test("period counts from the newest self trigger when no choice is set", async () => {
  const s = await rig({ everyMinutes: 60 });
  await s.selfTrigger(START);
  await s.job.run(START + 59 * MINUTE);
  expect(s.rows).toEqual([]);
  await s.job.run(START + 60 * MINUTE);
  expect(s.rows).toHaveLength(1);
  expect(s.rows[0]!.text).toContain("The owner's period of 60 minutes set this wake.");

  // A timer wake ran at T, then a task-result turn of self began at T+30m: next timer wake is T+90m.
  const t = await rig({ everyMinutes: 60, lastWakeAt: START });
  await t.selfTrigger(START + 30 * MINUTE, "[event] task completed");
  await t.job.run(START + 60 * MINUTE);
  expect(t.rows).toEqual([]);
  await t.job.run(START + 89 * MINUTE);
  expect(t.rows).toEqual([]);
  await t.job.run(START + 90 * MINUTE);
  expect(t.rows).toHaveLength(1);
});

// Purpose: a choice of minutes: 180 holds until S+180m, then fires once with its note and clears ha_wake across restarts.
test("set_next_wake minutes holds past the owner period, fires once with note, and survives restart without double firing", async () => {
  const s = await rig({ everyMinutes: 60, lastWakeAt: START });
  const seq = await s.selfTrigger(START);
  await s.chooseWake(seq, START, { minutes: 180, note: "check build status\nline two" });

  await s.job.run(START + 60 * MINUTE);
  await s.job.run(START + 179 * MINUTE);
  expect(s.rows).toEqual([]);

  await s.job.run(START + 180 * MINUTE);
  expect(s.rows).toHaveLength(1);
  expect(s.rows[0]!.text).toContain(`You set this wake in your turn of ${localStamp(START, ZONE)}.\nYour note: check build status\nline two`);
  expect(await s.db.database.get("SELECT last_wake_at, next_at, set_in, note FROM ha_wake WHERE id = 1")).toEqual({
    last_wake_at: START + 180 * MINUTE,
    next_at: null,
    set_in: null,
    note: null,
  });

  // A restarted job on the same database one minute later writes no second row.
  const restarted = await rig({ everyMinutes: 60, database: s.db });
  await restarted.job.run(START + 181 * MINUTE);
  expect(restarted.rows).toEqual([]);
});

// Purpose: a choice of no timer wake holds until a new turn of self begins, and any earlier new turn ends a pending choice.
test("none holds across hours until S2 resets to the period; an intervening trigger S2 supersedes an unreached choice", async () => {
  const s = await rig({ everyMinutes: 60, lastWakeAt: START });
  const seq1 = await s.selfTrigger(START);
  await s.chooseWake(seq1, START, {});
  await s.job.run(START + 600 * MINUTE); // S+10h
  expect(s.rows).toEqual([]);

  const seq2 = await s.selfTrigger(START + 600 * MINUTE, "[note] owner message arrived");
  expect(seq2).toBeGreaterThan(seq1);
  await s.job.run(START + 659 * MINUTE);
  expect(s.rows).toEqual([]);
  await s.job.run(START + 660 * MINUTE);
  expect(s.rows).toHaveLength(1);
  expect(s.rows[0]!.text).toContain("The owner's period of 60 minutes set this wake.");

  // A choice made in S is also ended immediately when S2 arrives before the chosen time.
  const t = await rig({ everyMinutes: 60, lastWakeAt: START });
  const s1 = await t.selfTrigger(START);
  await t.chooseWake(s1, START, { minutes: 180, note: "stale" });
  await t.selfTrigger(START + 10 * MINUTE, "[event] task done");
  await t.job.run(START + 65 * MINUTE);
  expect(t.rows).toEqual([]);
  await t.job.run(START + 70 * MINUTE);
  expect(t.rows).toHaveLength(1);
  expect(t.rows[0]!.text).toContain("The owner's period of 60 minutes set this wake.");
  expect(t.rows[0]!.text).not.toContain("stale");
});

// Purpose: quiet hours hold an agent choice until they end, and everyMinutes 0 suppresses an agent choice too.
test("quiet hours delay a chosen wake until they end, and everyMinutes 0 suppresses it", async () => {
  const s = await rig({ everyMinutes: 60, lastWakeAt: START });
  const seq = await s.selfTrigger(START);
  await s.chooseWake(seq, START, { minutes: 30 });

  s.state.quiet = true;
  await s.job.run(START + 30 * MINUTE);
  await s.job.run(START + 45 * MINUTE);
  expect(s.rows).toEqual([]);

  s.state.quiet = false;
  await s.job.run(START + 46 * MINUTE);
  expect(s.rows).toHaveLength(1);
  expect(s.rows[0]!.text).toContain(`You set this wake in your turn of ${localStamp(START, ZONE)}.`);

  const off = await rig({ everyMinutes: 0, lastWakeAt: START });
  const offSeq = await off.selfTrigger(START);
  await off.chooseWake(offSeq, START, { minutes: 10 });
  await off.job.run(START + 60 * MINUTE);
  expect(off.rows).toEqual([]);
});

// Purpose: the wake job writes one row per period and remembers the wake time with it.
test("the wake job writes one row per period", async () => {
  const s = await rig({ everyMinutes: 10, lastWakeAt: START });
  await s.job.run(START + 9 * MINUTE);
  expect(s.rows).toEqual([]);
  await s.job.run(START + 10 * MINUTE);
  expect(s.rows).toHaveLength(1);
  await s.job.run(START + 10 * MINUTE + 30_000);
  expect(s.rows).toHaveLength(1);
  await s.job.run(START + 19 * MINUTE);
  expect(s.rows).toHaveLength(1);
  await s.job.run(START + 20 * MINUTE);
  expect(s.rows).toHaveLength(2);
});

// Purpose: a gateway restart keeps the wake period, because the last wake time is read from `ha_wake`.
test("a restarted job on the same database keeps the wake period", async () => {
  const first = await rig({ everyMinutes: 60 });
  await first.job.run(START);
  expect(first.rows).toHaveLength(1);
  const restarted = await rig({ everyMinutes: 60, database: first.db });
  await restarted.job.run(START + 45 * MINUTE);
  expect(restarted.rows).toEqual([]);
  await restarted.job.run(START + 60 * MINUTE);
  expect(restarted.rows).toHaveLength(1);
});

// Purpose: the wake input states the trigger, the time, the owner's last journal message, presence, and who set the wake.
test("the wake input is one line of facts", () => {
  // The owner wrote 23 minutes ago on Telegram, is at the Mac, and the owner's period set this wake.
  expect(wakeInput(START, ZONE, { label: (conv: string) => conv, lastOwner: { at: START - 23 * MINUTE, conv: "telegram" }, present: true, everyMinutes: 60 })).toBe(
    `[wake] The host's timer woke you; the owner did not ask for anything. Now Thursday 2026-11-05 14:00. `
      + `The owner's last message was 23 minutes ago, in telegram. The owner is at the Mac. `
      + `The owner's period of 60 minutes set this wake.`,
  );
  // No owner_said row in the journal, the owner is not at the Mac, and the agent set this wake with a note.
  expect(wakeInput(START, ZONE, { label: (conv: string) => conv,
    lastOwner: undefined,
    present: false,
    choice: { setAt: START - 180 * MINUTE, note: "check x\ny" },
  })).toBe(
    `[wake] The host's timer woke you; the owner did not ask for anything. Now Thursday 2026-11-05 14:00. `
      + `The journal holds no message from the owner. The owner is not at the Mac. `
      + `You set this wake in your turn of Thursday 2026-11-05 11:00.\nYour note: check x\ny`,
  );
  // (a) The agent's wake note comes last, after the facts of the first case.
  expect(wakeInput(START, ZONE, { label: (conv: string) => conv,
    lastOwner: { at: START - 23 * MINUTE, conv: "telegram" },
    present: true,
    everyMinutes: 60,
    note: { text: "check the board\n", truncated: false },
  })).toBe(
    `[wake] The host's timer woke you; the owner did not ask for anything. Now Thursday 2026-11-05 14:00. `
      + `The owner's last message was 23 minutes ago, in telegram. The owner is at the Mac. `
      + `The owner's period of 60 minutes set this wake.`
      + `\nYour note for a wake, memory/wakeup.md:\ncheck the board\n`,
  );
  // (b) With the agent's own wake choice, its `Your note:` line comes before the wake note; a cut note says so.
  const cut = wakeInput(START, ZONE, { label: (conv: string) => conv,
    lastOwner: undefined,
    present: false,
    choice: { setAt: START - 180 * MINUTE, note: "check x" },
    note: { text: "x".repeat(MEMORY_READ_CAP), truncated: true },
  });
  expect(cut.indexOf("Your note: check x")).toBeGreaterThan(-1);
  expect(cut.indexOf("Your note: check x")).toBeLessThan(cut.indexOf("Your note for a wake, memory/wakeup.md:"));
  expect(cut.endsWith(`\n[truncated at ${MEMORY_READ_CAP} characters]`)).toBe(true);
});

// Purpose: wakeNote gives the note, cut or not, and nothing for no file, a blank file and a symlink.
test("wakeNote reads memory/wakeup.md and gives nothing for no file, a blank file or a symlink", async () => {
  const note = await startRig("Check the build.\n");
  expect(wakeNote(note.personaDir)).toEqual({ text: "Check the build.\n", truncated: false });
  const long = await startRig("x".repeat(MEMORY_READ_CAP + 10));
  expect(wakeNote(long.personaDir)).toEqual({ text: "x".repeat(MEMORY_READ_CAP), truncated: true });
  for (const none of [undefined, "  \n\n", "symlink"] as const) {
    expect(wakeNote((await startRig(none)).personaDir), String(none)).toBeUndefined();
  }
});

/** A persona directory whose `memory/wakeup.md` is `note`, a symlink, or absent. */
const startRig = async (note: string | "symlink" | undefined, present = true) => {
  const personaDir = mkdtempSync(join(tmpdir(), "ha-start-"));
  dirs.push(personaDir);
  mkdirSync(join(personaDir, "memory"));
  if (note === "symlink") {
    writeFileSync(join(personaDir, "elsewhere.md"), "outside\n");
    symlinkSync(join(personaDir, "elsewhere.md"), join(personaDir, "memory", "wakeup.md"));
  } else if (note !== undefined) writeFileSync(join(personaDir, "memory", "wakeup.md"), note);
  const db = await openDb(":memory:");
  const rows: Notification[] = [];
  const stages: [string, Record<string, unknown> | undefined][] = [];
  const job = startJobOf({
    personaDir,
    presence: { reading: () => reading(present) } as Pick<Presence, "reading">,
    notifier: createNotifier({ database: db.database, now: () => START, quiet: QUIET }),
    announce: (row) => { rows.push(row); },
    timeZone: ZONE,
    onStage: (stage, fields) => stages.push([stage, fields]),
  });
  return { job, rows, stages, db, personaDir };
};

// Purpose: the start job writes the note as one row once per process, with the exact lines.
test("a start note gives one self:start row once per process, cut and not cut", async () => {
  const s = await startRig("Check the build.\n");
  await s.job.run(START);
  await s.job.run(START + MINUTE);
  expect(s.rows.map((row) => [row.taskId, row.kind, row.via])).toEqual([["self:start", "self_input", "wake"]]);
  expect(s.rows[0]!.text).toBe([
    "[wake] The host has just started; the owner did not ask for anything. Now Thursday 2026-11-05 14:00. The owner is at the Mac.",
    "Your note for a wake, memory/wakeup.md:",
    "Check the build.\n",
  ].join("\n"));
  expect(s.stages).toEqual([["start_turn", { note_chars: "Check the build.\n".length }]]);
  expect(await s.db.database.all("SELECT conv FROM ha_notifications")).toEqual([{ conv: "self" }]);

  const long = await startRig("x".repeat(MEMORY_READ_CAP + 10), false);
  await long.job.run(START);
  expect(long.rows[0]!.text).toBe([
    "[wake] The host has just started; the owner did not ask for anything. Now Thursday 2026-11-05 14:00. The owner is not at the Mac.",
    "Your note for a wake, memory/wakeup.md:",
    "x".repeat(MEMORY_READ_CAP),
    `[truncated at ${MEMORY_READ_CAP} characters]`,
  ].join("\n"));
  expect(long.rows[0]!.text).toBe(startInput(START, ZONE, false, { text: "x".repeat(MEMORY_READ_CAP), truncated: true }));
  expect(long.stages).toEqual([["start_turn", { note_chars: MEMORY_READ_CAP }]]);
});

// Purpose: no note, a blank note and a symlink write no row, and the stage line says 0 characters.
test("no note, a blank note and a symlink give no row", async () => {
  for (const note of [undefined, "  \n\n", "symlink"] as const) {
    const s = await startRig(note);
    await s.job.run(START);
    expect(s.rows, String(note)).toEqual([]);
    expect(await s.db.database.all("SELECT id FROM ha_notifications"), String(note)).toEqual([]);
    expect(s.stages, String(note)).toEqual([["start_turn", { note_chars: 0 }]]);
  }
});

// Purpose: k-wakedelta-1's two fact lines sit between the [wake] facts and memory/wakeup.md, and are absent with no delta.
test("the wake input states the delta lines after the facts and before the wake note", () => {
  const base = { label: (conv: string) => conv, lastOwner: undefined, present: false, everyMinutes: 60 };
  const note = { text: "check the garden", truncated: false };
  const zero = { ownerLines: [], taskChanges: 0, libraryWrites: 0, toolErrors: 0, guardDenials: 0, consecutiveNoAction: 4 };
  const plain = wakeInput(START, ZONE, { ...base, note });
  const text = wakeInput(START, ZONE, { ...base, note, delta: zero });
  const [facts, rest] = plain.split("\nYour note for a wake");
  expect(text).toBe(
    `${facts}\nSince your last reply in self: no new owner line, no task change, no library write, no tool error, no guard denial.`
      + `\nRecent timer wakes in self with no tool call and no post_note: 4 in a row.\nYour note for a wake${rest}`,
  );
  expect(wakeInput(START, ZONE, { ...base, delta: { ...zero, consecutiveNoAction: 0, toolErrors: 2 } }).split("\n").slice(1)).toEqual([
    "Since your last reply in self: 2 tool errors.",
  ]);
});

// Purpose: k-wakedelta-1's E3 guard: a failed delta read logs wake_delta_failed and the wake still fires; a read delta reaches the input.
test("wakeJobOf passes the read delta to the input, and a failed read logs one stage line and still writes the row", async () => {
  for (const fail of [false, true]) {
    const db = await openDb(":memory:");
    const rows: Notification[] = [];
    const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
    const job = wakeJobOf({
      database: db.database,
      everyMinutes: () => 1,
      quiet: () => false,
      notifier: createNotifier({ database: db.database, now: () => START, quiet: QUIET }),
      announce: (row) => { rows.push(row); },
      readDelta: async () => {
        if (fail) throw new Error("no such table");
        return { ownerLines: [], taskChanges: 1, libraryWrites: 0, toolErrors: 0, guardDenials: 0, consecutiveNoAction: 0 };
      },
      onStage: (stage, fields) => { stages.push({ stage, ...(fields === undefined ? {} : { fields }) }); },
      input: (now, lastOwner, choice, delta) =>
        wakeInput(now, ZONE, { label: (conv: string) => conv, lastOwner, present: false, choice, everyMinutes: 1, ...(delta === undefined ? {} : { delta }) }),
    });
    await job.run(START + 60 * MINUTE);
    expect(rows.length).toBe(1);
    expect(rows[0]!.text.includes("Since your last reply in self: 1 task change.")).toBe(!fail);
    expect(stages).toEqual(fail ? [{ stage: "wake_delta_failed", fields: { message: "no such table" } }] : []);
    await db.close();
  }
});
