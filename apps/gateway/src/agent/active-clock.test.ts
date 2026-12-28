// Purpose: the task's active clock (k-taskcap-1) banks only running time, survives a reopen and a restart, and resets on the owner's allow.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db/open";
import {
  pauseActiveClock,
  readActiveMs,
  resetActiveClock,
  startActiveClock,
  syncActiveClock,
} from "./active-clock";
import { HOUR, START, setup, until } from "./recover-fixture";

const MINUTE = 60_000;

const clockOf = (s: Awaited<ReturnType<typeof setup>>, taskId: string) =>
  s.db.database.get<{ active_ms: number; active_since: number | null }>(
    "SELECT active_ms, active_since FROM ha_tasks WHERE id = ?",
    taskId,
  );

test("a new task row starts with an empty, paused clock", async () => {
  const s = await setup();
  const taskId = await s.insertTask();
  expect(await clockOf(s, taskId)).toEqual({ active_ms: 0, active_since: null });
  expect(await readActiveMs(s.db.database, taskId, START + HOUR)).toBe(0);
});

test("start, pause and resume bank only the running spells, and a second start or pause changes nothing", async () => {
  const s = await setup();
  const db = s.db.database;
  const taskId = await s.insertTask();
  await startActiveClock(db, taskId, START);
  await startActiveClock(db, taskId, START + 5 * MINUTE);
  expect(await clockOf(s, taskId)).toEqual({ active_ms: 0, active_since: START });
  expect(await readActiveMs(db, taskId, START + 10 * MINUTE)).toBe(10 * MINUTE);

  await pauseActiveClock(db, taskId, START + 30 * MINUTE);
  await pauseActiveClock(db, taskId, START + 40 * MINUTE);
  expect(await clockOf(s, taskId)).toEqual({ active_ms: 30 * MINUTE, active_since: null });
  // Two hours paused (waiting for the owner) add nothing.
  expect(await readActiveMs(db, taskId, START + 150 * MINUTE)).toBe(30 * MINUTE);

  await startActiveClock(db, taskId, START + 150 * MINUTE);
  expect(await readActiveMs(db, taskId, START + 181 * MINUTE)).toBe(61 * MINUTE);
});

test("sync runs the clock only in running and pauses it in every other state", async () => {
  const s = await setup();
  const db = s.db.database;
  const taskId = await s.insertTask();
  await syncActiveClock(db, taskId, "running", START);
  await syncActiveClock(db, taskId, "waiting_user", START + 20 * MINUTE);
  await syncActiveClock(db, taskId, "waiting_user", START + 80 * MINUTE);
  await syncActiveClock(db, taskId, "running", START + 80 * MINUTE);
  await syncActiveClock(db, taskId, "needs_attention", START + 90 * MINUTE);
  expect(await clockOf(s, taskId)).toEqual({ active_ms: 30 * MINUTE, active_since: null });
});

test("a clock that went backwards banks nothing negative", async () => {
  const s = await setup();
  const db = s.db.database;
  const taskId = await s.insertTask();
  await startActiveClock(db, taskId, START);
  expect(await readActiveMs(db, taskId, START - MINUTE)).toBe(0);
  await pauseActiveClock(db, taskId, START - MINUTE);
  expect(await clockOf(s, taskId)).toEqual({ active_ms: 0, active_since: null });
});

test("reset gives a fresh budget, running from now or paused", async () => {
  const s = await setup();
  const db = s.db.database;
  const taskId = await s.insertTask();
  await startActiveClock(db, taskId, START);
  await resetActiveClock(db, taskId, START + HOUR);
  expect(await clockOf(s, taskId)).toEqual({ active_ms: 0, active_since: START + HOUR });
  await resetActiveClock(db, taskId, START + 2 * HOUR, false);
  expect(await clockOf(s, taskId)).toEqual({ active_ms: 0, active_since: null });
});

test("the banked clock survives closing and reopening the database", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-clock-"));
  try {
    const path = join(directory, "homeagent.sqlite");
    const first = await openDb(path);
    await first.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, revision,
         worktree_path, executor, created_at)
       VALUES ('t-1', 'demo', 'key-1', 'o', '[]', '[]', 'running', 1, '/tmp/t-1', 'pi', ?)`,
      START,
    );
    await startActiveClock(first.database, "t-1", START);
    await pauseActiveClock(first.database, "t-1", START + 25 * MINUTE);
    await startActiveClock(first.database, "t-1", START + 60 * MINUTE);
    await first.close();
    const second = await openDb(path);
    expect(await readActiveMs(second.database, "t-1", START + 65 * MINUTE)).toBe(30 * MINUTE);
    await second.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a restart keeps the banked time, drops the downtime and counts on from the resume", async () => {
  const s = await setup();
  const db = s.db.database;
  const taskId = await s.insertTask({ state: "running", executor: "pi", session_id: "session-1", timeout_at: START + HOUR });
  // The previous process banked 40 minutes and ran 10 more up to its newest event at START; then it died.
  await s.insertToolUse(taskId, 1, "Bash");
  await s.insertToolResult(taskId, 2, "ok");
  await db.run("UPDATE ha_tasks SET active_ms = ?, active_since = ? WHERE id = ?", 40 * MINUTE, START - 10 * MINUTE, taskId);
  s.clock.now = START + 5 * HOUR;

  expect(await s.recover()).toMatchObject({ resumed: 1 });
  expect(await clockOf(s, taskId)).toEqual({ active_ms: 50 * MINUTE, active_since: null });
  // A second pass changes nothing.
  await s.recover();
  expect(await clockOf(s, taskId)).toMatchObject({ active_ms: 50 * MINUTE });

  await until(() => s.streams.length === 1);
  s.streams[0]!.push({ type: "init", sessionId: "session-1" });
  await until(async () => (await clockOf(s, taskId))?.active_since === START + 5 * HOUR);
  expect(await readActiveMs(db, taskId, START + 5 * HOUR + 5 * MINUTE)).toBe(55 * MINUTE);
  // 55 running minutes: the hour is not up although the stored deadline is long past.
  expect(await db.get("SELECT 1 FROM ha_requests WHERE task = ? AND kind = 'time_cap'", taskId)).toBeUndefined();

  s.clock.now += 5 * MINUTE;
  s.streams[0]!.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await until(async () => (await s.row(taskId))?.state === "completed");
  await until(async () => (await clockOf(s, taskId))?.active_since === null);
  expect(await clockOf(s, taskId)).toEqual({ active_ms: 55 * MINUTE, active_since: null });
});
