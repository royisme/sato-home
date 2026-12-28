// The routines rows (k-routine-1, k-self-1): a kept routine holds the controller's text; a due
// occurrence is claimed exactly once and written with its claim as one input row of `self`, never
// started as a task.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../test/harness";
import { openDb } from "../db/open";
import { createNotifier } from "./notify";
import { createReminders, dueAt, localDateTime } from "./reminders";
import { createRoutines, type RoutineAdd } from "./routines";

const QUIET = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const DAY = 24 * 60 * 60_000;
const TEXT = "review the open changes";

const setup = async (path = ":memory:") => {
  const db = await openDb(path);
  const clock = new FakeClock("2026-11-05T19:00:00Z");
  const notifier = createNotifier({ database: db.database, now: () => clock.now(), quiet: QUIET });
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const deps = {
    database: db.database,
    notifier,
    now: () => clock.now(),
    timeZone: QUIET.timeZone,
    onStage: (stage: string, fields?: Record<string, unknown>) => { stages.push({ stage, fields }); },
  };
  const routines = createRoutines(deps);
  const add = async (over: Partial<RoutineAdd> = {}) => {
    const result = await routines.add({ title: "check", text: TEXT, repeat: "daily", time: "14:00", ...over });
    if (!result.added) throw new Error(result.reason);
    return result.routine;
  };
  const row = (id: string) => db.database.get<{ due_at: number; enabled: number; status: string; task_json: string | null }>(
    "SELECT due_at, enabled, status, task_json FROM ha_reminders WHERE id = ?", id,
  );
  return { db, clock, notifier, stages, deps, routines, add, row };
};

// Purpose: a due routine is claimed once and becomes one self_input row with the exact text, never a task.
test("a due routine gives one self_input row with the exact text, written with the claim, never a task", async () => {
  const s = await setup();
  try {
    const kept = await s.add();
    expect(await s.row(kept.id)).toMatchObject({ enabled: 1, status: "pending", task_json: null });
    await s.clock.advance(DAY);
    const due = kept.dueAt;

    const { notifications } = await s.routines.fireDue();
    expect(notifications.map((row) => [row.taskId, row.kind, row.via, row.text])).toEqual([[
      `routine:${kept.id}:0:${due}`, "self_input", "routine",
      `[routine ${kept.id}] Due Friday 2026-11-06 14:00; now Friday 2026-11-06 14:00. Repeat: daily. Kept as: ${TEXT}`,
    ]]);
    // The post-claim revision rides on the row, so delivery can tell this occurrence from the next.
    expect(notifications[0]!.routine).toEqual({ id: kept.id, scheduledAt: due, revision: 1 });
    expect(await s.db.database.all("SELECT task, conv, status FROM ha_notifications")).toEqual([
      { task: `routine:${kept.id}:0:${due}`, conv: "self", status: "pending" },
    ]);
    // The series advances; a fresh service on the same rows, or a second fire at once, fires nothing.
    expect((await s.row(kept.id))?.due_at).toBe(due + DAY);
    expect((await createRoutines(s.deps).fireDue()).notifications).toEqual([]);
    // The next occurrence is its own row (evo-c1): the earlier one still waits, never merged into it.
    await s.clock.advance(DAY);
    const next = (await s.routines.fireDue()).notifications;
    expect(next).toHaveLength(1);
    expect(next[0]!.id).not.toBe(notifications[0]!.id);
    expect(next[0]!.taskId).toBe(`routine:${kept.id}:1:${due + DAY}`);
    expect((await s.notifier.get(notifications[0]!.id))?.status).toBe("pending");
    // Nothing but rows happened: no task exists for the occurrence.
    expect(await s.db.database.get("SELECT id FROM ha_tasks")).toBeUndefined();
    expect(s.stages).toEqual([]);
  } finally { await s.db.close(); }
});

// Purpose: a restart never replays a claimed occurrence.
test("closing and reopening storage never replays a claimed occurrence", async () => {
  const directory = mkdtempSync(join(import.meta.dir, ".routine-db-"));
  const path = join(directory, "state.sqlite");
  try {
    const first = await setup(path);
    const kept = await first.add();
    await first.clock.advance(DAY);
    expect((await first.routines.fireDue()).notifications).toHaveLength(1);
    await first.db.close();
    const restarted = await setup(path);
    try {
      expect((await restarted.routines.fireDue()).notifications).toEqual([]);
    } finally { await restarted.db.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

// Purpose: disabled and say rows never fire as routines, and a future occurrence stays pending.
test("disabled and say rows never fire, and future task occurrences stay pending", async () => {
  const s = await setup();
  try {
    const kept = await s.add();
    await s.routines.setEnabled(kept.id, true, false);
    await s.clock.advance(DAY);
    expect((await s.routines.fireDue()).notifications).toEqual([]);
    await s.routines.setEnabled(kept.id, false, true);
    await s.db.database.run("UPDATE ha_reminders SET kind = 'say'");
    expect((await s.routines.fireDue()).notifications).toEqual([]);
    await s.db.database.run("UPDATE ha_reminders SET kind = 'task', due_at = ?", s.clock.now() + DAY);
    expect((await s.routines.fireDue()).notifications).toEqual([]);
    expect(s.stages).toEqual([]);
  } finally { await s.db.close(); }
});

// Purpose: the say-reminder job leaves routine rows for the routine job.
test("the say-reminder job leaves routine rows for the routine job", async () => {
  const s = await setup();
  try {
    const kept = await s.add();
    const reminders = createReminders({
      database: s.db.database, notifier: s.notifier, now: s.deps.now, timeZone: QUIET.timeZone,
    });
    await s.clock.advance(DAY);
    expect(await reminders.fireDue()).toEqual([]);
    expect((await s.row(kept.id))?.status).toBe("pending");
    expect((await s.routines.fireDue()).notifications).toHaveLength(1);
  } finally { await s.db.close(); }
});

// Purpose: add refuses what it cannot keep, with a reason and no row; describe shows the title, the time, the repeat and the text with no project or gate, and says when a row kept before titles has none (k-rtntitle-1).
test("add refuses what it cannot keep, and describe names the time, the repeat and the text", async () => {
  const s = await setup();
  try {
    const call = async (over: Partial<RoutineAdd>) => {
      const result = await s.routines.add({ title: "check", text: TEXT, repeat: "daily", time: "14:00", ...over });
      return result.added ? result.routine : result.reason;
    };
    expect(await call({ time: "5pm" })).toBe("5pm is not a 24-hour HH:MM time.");
    expect(await call({ repeat: "weekly" })).toBe("a weekly routine needs a weekday (mon..sun).");
    expect(await call({ text: "  " })).toBe("the text is empty.");
    expect(await call({ title: "  " })).toBe("the title is empty.");
    expect(await s.routines.list()).toHaveLength(0);

    const daily = await s.add();
    expect(s.routines.describe(daily)).toBe(`${daily.id}: title "check", every day at 14:00, "${TEXT}", enabled.`);
    const weekly = await s.add({ repeat: "weekly", time: "09:00", weekday: 1 });
    expect(s.routines.describe(weekly)).toBe(`${weekly.id}: title "check", every Monday at 09:00, "${TEXT}", enabled.`);
    const once = await s.add({ repeat: "once", time: "15:00" });
    expect(s.routines.describe(once)).toBe(
      `${once.id}: title "check", once at 2026-11-05T15:00:00-05:00 (America/Toronto), "${TEXT}", enabled.`,
    );
    // A title's blanks fold to single spaces, and a row kept before titles reads as having none.
    const spaced = await s.add({ title: "  工作日  起床 " });
    expect(spaced.title).toBe("工作日 起床");
    await s.db.database.run("UPDATE ha_reminders SET title = NULL WHERE id = ?", daily.id);
    const old = (await s.routines.list()).find((routine) => routine.id === daily.id)!;
    expect(old.title).toBeUndefined();
    expect(s.routines.describe(old)).toBe(`${daily.id}: no title, every day at 14:00, "${TEXT}", enabled.`);
    // What the owner turns off reads as disabled, with where to turn it back on.
    await s.routines.setEnabled(once.id, true, false);
    const fresh = (await s.routines.list()).find((routine) => routine.id === once.id)!;
    expect(s.routines.describe(fresh)).toContain("disabled (turn it on in Telegram /routines)");
  } finally { await s.db.close(); }
});

// Purpose: setTitle gives a pending routine the agent's title with its blanks folded and leaves the plan revision alone (a title is not what runs or when, evo-review-fixes), and refuses an empty title or a row that is not pending (k-rtntitle-2).
test("setTitle changes the title and keeps the plan revision of a pending routine", async () => {
  const s = await setup();
  try {
    const kept = await s.add();
    await s.db.database.run("UPDATE ha_reminders SET title = NULL WHERE id = ?", kept.id);
    await s.routines.setEnabled(kept.id, true, false);
    const before = await s.db.database.get<Record<string, unknown>>("SELECT * FROM ha_reminders WHERE id = ?", kept.id);
    // setEnabled already bumped the revision to 1; setTitle leaves it there.
    expect(await s.routines.setTitle(kept.id, "  每天  复查 "))
      .toEqual({ set: true, routine: { ...kept, title: "每天 复查", enabled: false, planRevision: 1 } });
    expect(await s.db.database.get("SELECT * FROM ha_reminders WHERE id = ?", kept.id))
      .toEqual({ ...before, title: "每天 复查", plan_revision: 1 });
    expect(await s.routines.setTitle(kept.id, "  ")).toEqual({ set: false, reason: "the title is empty." });
    expect(await s.routines.setTitle("rt-404", "x")).toEqual({ set: false, reason: "no routine has the id rt-404." });
    await s.routines.cancel(kept.id);
    expect(await s.routines.setTitle(kept.id, "x")).toEqual({ set: false, reason: `no routine has the id ${kept.id}.` });
  } finally { await s.db.close(); }
});

// Purpose: list returns every pending routine, soonest first, with no cap at ten (d-rtnall-1).
test("list returns all twelve kept routines, soonest first", async () => {
  const s = await setup();
  try {
    const added: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      added.push((await s.add({ title: `r${i}`, time: `15:${String(i).padStart(2, "0")}` })).id);
    }
    expect((await s.routines.list()).map((routine) => routine.id)).toEqual(added);
  } finally {
    await s.db.close();
  }
});

// Purpose: days_from_today names the local day exactly (0 future today, 1..366 ahead), refuses a
// past time today as past_due instead of rolling it to tomorrow, and is refused for daily/weekly
// and out of range; omitting it keeps the next-occurrence behavior (evo-c1).
test("days_from_today computes the local day and refuses past, repeating and out-of-range asks", async () => {
  const s = await setup();
  try {
    const at = s.clock.now();
    const today = await s.add({ repeat: "once", time: "15:00", daysFromToday: 0 });
    expect(today.dueAt).toBe(dueAt(at, 0, "15:00", QUIET.timeZone));
    expect(localDateTime(today.dueAt, QUIET.timeZone)).toBe("2026-11-05T15:00:00-05:00");
    const tomorrow = await s.add({ repeat: "once", time: "09:00", daysFromToday: 1 });
    expect(localDateTime(tomorrow.dueAt, QUIET.timeZone)).toBe("2026-11-06T09:00:00-05:00");
    const farthest = await s.add({ repeat: "once", time: "09:00", daysFromToday: 366 });
    expect(farthest.dueAt).toBe(dueAt(at, 366, "09:00", QUIET.timeZone));
    // Without the day count a past once time still rolls to tomorrow, as before.
    const rolled = await s.add({ repeat: "once", time: "09:00" });
    expect(rolled.dueAt).toBe(dueAt(at, 1, "09:00", QUIET.timeZone));

    const refused = async (over: Partial<RoutineAdd>) => {
      const result = await s.routines.add({ title: "check", text: TEXT, repeat: "once", time: "15:00", ...over });
      return result.added ? result.routine : result.reason;
    };
    expect(await refused({ daysFromToday: 0, time: "09:00" })).toContain("past_due");
    expect(await refused({ daysFromToday: 1, repeat: "daily" })).toContain("days_from_today");
    expect(await refused({ daysFromToday: 1, repeat: "weekly", weekday: 1 })).toContain("days_from_today");
    expect(await refused({ daysFromToday: 367 })).toContain("0 to 366");
    expect(await refused({ daysFromToday: -1 })).toContain("0 to 366");
    expect(await refused({ daysFromToday: 1.5 })).toContain("0 to 366");
    expect(await s.routines.list()).toHaveLength(4);
  } finally { await s.db.close(); }
});

// Purpose: a local time the spring-forward jump skips does not occur and is refused, while the
// first real time after the jump that same day is kept (evo-c1).
test("a spring-forward local time that does not occur is refused", async () => {
  const s = await setup();
  try {
    // Saturday 2026-03-07 noon EST; Toronto springs forward over 02:00-03:00 that night.
    const dst = createRoutines({ ...s.deps, now: () => Date.parse("2026-03-07T17:00:00Z") });
    const skipped = await dst.add({ title: "check", text: TEXT, repeat: "once", time: "02:30", daysFromToday: 1 });
    expect(skipped.added).toBe(false);
    if (!skipped.added) expect(skipped.reason).toContain("does not occur");
    const after = await dst.add({ title: "check", text: TEXT, repeat: "once", time: "03:30", daysFromToday: 1 });
    expect(after.added).toBe(true);
    if (after.added) expect(localDateTime(after.routine.dueAt, QUIET.timeZone)).toBe("2026-03-08T03:30:00-04:00");
    expect(await dst.list()).toHaveLength(1);
  } finally { await s.db.close(); }
});

// Purpose: a space-bound routine keeps its space key, source turn, reason and origin call at
// plan revision 1; the key survives a rename, a replayed call returns it, a conflicting replay is
// refused, and cancel bumps the revision (evo-c1).
test("a space-bound routine binds stably, replays by origin call and bumps its revision", async () => {
  const s = await setup();
  try {
    await s.db.database.run("INSERT INTO ha_threads (id, name, created_at) VALUES (7, 'Kitchen', 1)");
    await s.db.database.run("INSERT INTO ha_events (at, kind, conv, payload) VALUES (1, 'owner_said', 'thread:id:7', '{}')");
    const seq = (await s.db.database.get<{ seq: number }>("SELECT MAX(seq) AS seq FROM ha_events"))!.seq;
    const input: RoutineAdd = {
      title: "check", text: TEXT, repeat: "once", time: "15:00", daysFromToday: 1,
      reason: "owner asked at breakfast", conv: "thread:id:7", sourceSeq: seq, originCall: `${seq}:1`,
    };
    const bound = await s.routines.add(input);
    expect(bound.added).toBe(true);
    if (!bound.added) throw new Error(bound.reason);
    expect(bound.routine).toMatchObject({
      conv: "thread:id:7", planRevision: 1, reason: "owner asked at breakfast", sourceSeq: seq, originCall: `${seq}:1`,
    });

    // A rename moves only the name; the binding key is the id, so the row still names the space.
    await s.db.database.run("UPDATE ha_threads SET name = 'Renamed Kitchen' WHERE id = 7");
    expect((await s.routines.list()).find((routine) => routine.id === bound.routine.id)?.conv).toBe("thread:id:7");

    // The same call with the same parameters replays the kept routine; different ones conflict.
    const replay = await s.routines.add(input);
    expect(replay).toMatchObject({ added: true, replayed: true, routine: { id: bound.routine.id } });
    const conflict = await s.routines.add({ ...input, title: "other" });
    expect(conflict.added).toBe(false);
    if (!conflict.added) expect(conflict.reason).toContain("conflict");
    expect(await s.routines.list()).toHaveLength(1);

    // A reason past 300 characters is refused, and a source seq with no event row binds nothing.
    const long = await s.routines.add({ ...input, originCall: `${seq}:2`, reason: "x".repeat(301) });
    expect(long.added).toBe(false);
    const unbound = await s.routines.add({
      title: "check", text: TEXT, repeat: "daily", time: "14:00", sourceSeq: 999_999,
    });
    expect(unbound.added).toBe(true);
    if (unbound.added) expect(unbound.routine.sourceSeq).toBeUndefined();

    expect(await s.routines.cancel(bound.routine.id)).toBe(true);
    expect(await s.db.database.get<{ plan_revision: number }>(
      "SELECT plan_revision FROM ha_reminders WHERE id = ?", bound.routine.id,
    )).toEqual({ plan_revision: 2 });
  } finally { await s.db.close(); }
});

// Purpose: every routine change that took effect writes one routine_change row in its own transaction, with the space, the change and the revision after it and no text; a replay or a change that matched no row writes none (evo-review-fixes).
test("each routine change writes one routine_change audit row, and a no-op writes none", async () => {
  const s = await setup();
  try {
    const audit = async () => (await s.db.database.all<{ conv: string | null; payload: string }>(
      "SELECT conv, payload FROM ha_events WHERE kind = 'routine_change' ORDER BY seq",
    )).map((row): Record<string, unknown> => ({ conv: row.conv, ...(JSON.parse(row.payload) as Record<string, unknown>) }));
    await s.db.database.run("INSERT INTO ha_threads (id, name, created_at) VALUES (7, 'Kitchen', 1)");
    const input: RoutineAdd = { title: "check", text: TEXT, repeat: "daily", time: "14:00", conv: "thread:id:7", originCall: "1:1" };
    const kept = await s.routines.add(input);
    if (!kept.added) throw new Error(kept.reason);
    const id = kept.routine.id;
    expect(await s.routines.add(input)).toMatchObject({ added: true, replayed: true });
    expect(await s.routines.setTitle(id, "renamed")).toMatchObject({ set: true });
    expect(await s.routines.setEnabled(id, true, false)).toBe(true);
    expect(await s.routines.setEnabled(id, true, false)).toBe(false);
    expect(await s.routines.setEnabled(id, false, true)).toBe(true);
    expect(await s.routines.delete(id, false)).toBe(false);
    expect(await s.routines.delete(id, true)).toBe(true);
    expect(await s.routines.cancel(id)).toBe(false);
    expect(await s.routines.setTitle(id, "gone")).toMatchObject({ set: false });
    const other = await s.add();
    expect(await s.routines.cancel(other.id)).toBe(true);
    expect(await audit()).toEqual([
      { conv: null, id, space: "thread:id:7", change: "added", revision: 1 },
      { conv: null, id, space: "thread:id:7", change: "renamed", revision: 1 },
      { conv: null, id, space: "thread:id:7", change: "disabled", revision: 2 },
      { conv: null, id, space: "thread:id:7", change: "enabled", revision: 3 },
      { conv: null, id, space: "thread:id:7", change: "deleted", revision: 3 },
      { conv: null, id: other.id, space: null, change: "added", revision: 0 },
      { conv: null, id: other.id, space: null, change: "cancelled", revision: 1 },
    ]);
    expect(JSON.stringify(await audit())).not.toContain(TEXT);
  } finally { await s.db.close(); }
});

// Purpose: a once routine kept with days_from_today replays as the kept routine on a later day, from the kept row's own time; different parameters still conflict (evo-review-fixes).
test("replaying a days_from_today routine on a later day returns the kept routine", async () => {
  const s = await setup();
  try {
    const input: RoutineAdd = { title: "check", text: TEXT, repeat: "once", time: "15:00", daysFromToday: 0, originCall: "9:1" };
    const kept = await s.routines.add(input);
    if (!kept.added) throw new Error(kept.reason);
    await s.clock.advance(DAY);
    expect(await s.routines.add(input)).toMatchObject({ added: true, replayed: true, routine: { id: kept.routine.id } });
    const changed = await s.routines.add({ ...input, daysFromToday: 1 });
    expect(changed.added).toBe(false);
    if (!changed.added) expect(changed.reason).toContain("conflict");
    expect(await s.routines.list()).toHaveLength(1);
  } finally { await s.db.close(); }
});
