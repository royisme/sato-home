// Purpose: k-wakedelta-1's wake delta against a real sqlite: the counts since the newest agent_said of `self`
// (owner lines per conversation by label with host inputs left out, task changes, library writes, tool errors,
// guard denials), the no-action streak of answered timer wakes (tool_calls, post_note and the legacy side
// effects), and the fact lines with no advice wording (K3). No test calls a model or the network.

import { afterEach, expect, test } from "bun:test";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { openDb } from "../db/open";
import { readWakeDelta, wakeDeltaLines, type WakeDelta } from "./wake-delta";

const T = Date.UTC(2026, 11, 26, 12);
const MIN = 60_000;
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

const database = async (): Promise<SqliteDatabase> => {
  const db = await openDb(":memory:");
  closers.push(() => db.close());
  return db.database;
};
const label = (conv: string) => (conv === "thread:id:1" ? "thread:French" : conv);
/** One ha_events row; returns its seq. */
const ev = async (db: SqliteDatabase, at: number, kind: string, conv: string | null, payload: Record<string, unknown>) => {
  await db.run("INSERT INTO ha_events (at, kind, conv, payload) VALUES (?, ?, ?, ?)", at, kind, conv, JSON.stringify(payload));
  return (await db.get<{ seq: number }>("SELECT MAX(seq) AS seq FROM ha_events"))!.seq;
};
const task = (db: SqliteDatabase, id: string, at: number) => db.run(
  `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at)
   VALUES (?, 'p', ?, 'o', '[]', '[]', 'running', ?)`, id, `rk-${id}`, at,
);
let taskSeq = 0;
const taskEvent = (db: SqliteDatabase, at: number, kind: string, payload: Record<string, unknown> = {}) =>
  db.run("INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES ('t-x', ?, ?, ?, ?)", ++taskSeq, kind, JSON.stringify(payload), at);
const libraryUse = (db: SqliteDatabase, at: number, op: string, by = "task:t-x") =>
  db.run("INSERT INTO ha_library_use (at, path, op, by) VALUES (?, 'skill-lib/x.md', ?, ?)", at, op, by);
const guard = (db: SqliteDatabase, at: number, decision: string) =>
  db.run("INSERT INTO ha_guard_events (at, source, decision, rule, head) VALUES (?, 'brain', ?, 'r', 'h')", at, decision);
/** One timer wake of `self` and, unless `reply` is null, its reply; returns both seqs. */
const timerWake = async (db: SqliteDatabase, at: number, reply: Record<string, unknown> | null = {}, bound = true) => {
  const wake = await ev(db, at, "wake", "self", { text: "[wake] The host's timer woke you." });
  if (reply === null) return { wake, reply: undefined };
  const said = await ev(db, at + MIN, "agent_said", "self", { full: "[SILENT]", ...(bound ? { reply_to: wake } : {}), ...reply });
  return { wake, reply: said };
};
const ZERO: WakeDelta = { ownerLines: [], taskChanges: 0, libraryWrites: 0, toolErrors: 0, guardDenials: 0, consecutiveNoAction: 0 };

test("an empty journal gives zero counts, no streak and the one no-change line", async () => {
  const db = await database();
  const delta = await readWakeDelta(db, label);
  expect(delta).toEqual(ZERO);
  expect(wakeDeltaLines(delta)).toEqual([
    "Since your last reply in self: no new owner line, no task change, no library write, no tool error, no guard denial.",
  ]);
});

test("counts since the newest self reply: owner lines by label without host inputs, tasks, library, tool errors, denials", async () => {
  const db = await database();
  // Before the baseline: none of these count.
  await ev(db, T - 10 * MIN, "owner_said", "telegram", { text: "old" });
  await task(db, "t-old", T - 10 * MIN);
  await libraryUse(db, T - 10 * MIN, "write");
  await guard(db, T - 10 * MIN, "deny");
  await ev(db, T, "agent_said", "self", { full: "done" });
  // After it.
  await ev(db, T + 1, "owner_said", "thread:id:1", { text: "bonjour" });
  await ev(db, T + 2, "owner_said", "telegram", { text: "hi" });
  await ev(db, T + 3, "owner_said", "telegram", { text: "again" });
  await ev(db, T + 4, "owner_said", "telegram", { text: "[task report] t-x finished" });
  await ev(db, T + 5, "owner_said", "page", { text: "[routine morning] news" });
  await ev(db, T + 6, "owner_said", null, { text: "no conversation" });
  await ev(db, T + 7, "agent_said", "telegram", { full: "a reply elsewhere" });
  await task(db, "t-new", T + 8);
  await taskEvent(db, T + 9, "result");
  await taskEvent(db, T + 9, "progress");
  await taskEvent(db, T + 10, "question");
  await taskEvent(db, T + 11, "tool_result", { isError: true });
  await taskEvent(db, T + 11, "tool_result", { isError: false });
  await taskEvent(db, T + 11, "tool_result", {});
  await libraryUse(db, T + 12, "write");
  await libraryUse(db, T + 12, "remove");
  await libraryUse(db, T + 12, "read");
  await libraryUse(db, T + 12, "run");
  await guard(db, T + 13, "deny");
  await guard(db, T + 13, "ask");
  const delta = await readWakeDelta(db, label);
  expect(delta).toEqual({
    ownerLines: [{ label: "telegram", count: 2 }, { label: "thread:French", count: 1 }],
    taskChanges: 3, libraryWrites: 2, toolErrors: 1, guardDenials: 1, consecutiveNoAction: 0,
  });
  expect(wakeDeltaLines(delta)).toEqual([
    "Since your last reply in self: owner lines: 2 in telegram, 1 in thread:French; 3 task changes; 2 library writes; 1 tool error; 1 guard denial.",
  ]);
});

test("the streak counts newest answered timer wakes with tool_calls 0, skips an unanswered one and stops at an action", async () => {
  const db = await database();
  await timerWake(db, T, { tool_calls: 2 });
  await timerWake(db, T + 10 * MIN, { tool_calls: 0 });
  await ev(db, T + 15 * MIN, "wake", "self", { text: "[dream] not a timer wake" });
  await timerWake(db, T + 20 * MIN, { tool_calls: 0 }, false);
  await timerWake(db, T + 30 * MIN, { tool_calls: 0 });
  await timerWake(db, T + 40 * MIN, null);
  const delta = await readWakeDelta(db, label);
  expect(delta.consecutiveNoAction).toBe(3);
  expect(wakeDeltaLines(delta)[1]).toBe("Recent timer wakes in self with no tool call and no post_note: 3 in a row.");
});

test("a post_note inside the wake turn is an action even when tool_calls is 0", async () => {
  const db = await database();
  await timerWake(db, T, { tool_calls: 0 });
  const wake = await ev(db, T + 10 * MIN, "wake", "self", { text: "[wake] timer" });
  await ev(db, T + 10 * MIN + 1, "note", "self", { to: "telegram", text: "a note" });
  await ev(db, T + 11 * MIN, "agent_said", "self", { full: "[SILENT]", reply_to: wake, tool_calls: 0 });
  expect((await readWakeDelta(db, label)).consecutiveNoAction).toBe(0);
});

test("legacy replies with no tool_calls: a post_note, a library use of the turn, a task or a wake choice is an action", async () => {
  const effects: [name: string, act: (db: SqliteDatabase, wake: number, at: number) => Promise<unknown>][] = [
    ["post_note", (db, _wake, at) => ev(db, at + 1, "note", "self", { to: "page", text: "n" })],
    ["library use of the turn", (db, wake, at) => libraryUse(db, at + 2 * MIN, "write", `turn:self#${wake}`)],
    ["task created", (db, _wake, at) => task(db, "t-legacy", at + 1)],
    ["wake choice", (db, wake, at) => db.run("INSERT INTO ha_wake (id, last_wake_at, set_in) VALUES (1, ?, ?)", at, wake)],
  ];
  for (const [name, act] of effects) {
    const db = await database();
    await timerWake(db, T);
    const at = T + 10 * MIN;
    const wake = await ev(db, at, "wake", "self", { text: "[wake] timer" });
    await act(db, wake, at);
    await ev(db, at + MIN, "agent_said", "self", { full: "[SILENT]", reply_to: wake });
    expect([name, (await readWakeDelta(db, label)).consecutiveNoAction]).toEqual([name, 0]);
  }
  // Control: a library use by a task inside the window is not the turn's own; both legacy wakes count.
  const db = await database();
  await timerWake(db, T);
  const { wake } = await timerWake(db, T + 10 * MIN);
  await libraryUse(db, T + 10 * MIN + 1, "write", "task:t-other");
  expect(wake).toBeGreaterThan(0);
  expect((await readWakeDelta(db, label)).consecutiveNoAction).toBe(2);
});

test("the fact lines carry no advice or directive wording (K3)", () => {
  const lines = [
    ...wakeDeltaLines(ZERO),
    ...wakeDeltaLines({ ownerLines: [{ label: "page", count: 1 }], taskChanges: 1, libraryWrites: 1, toolErrors: 1, guardDenials: 1, consecutiveNoAction: 7 }),
  ].join("\n");
  expect(lines).not.toMatch(/\b(should|must|need to|consider|try|please|recommend)\b/i);
  expect(lines).toContain("1 task change; 1 library write; 1 tool error; 1 guard denial.");
  expect(lines).toContain(": 7 in a row.");
});
