// The routine tools (k-routine-1): `add_routine` keeps the model's own text, enabled; the text it kept comes back in the [routine] input of the fired
// occurrence. `list_routines` and `cancel_routine` mirror the reminder tools. Refusals carry a
// reason the model can repeat, and without a host the four tools answer instead of failing.
// `set_routine_title` changes a kept routine's title and nothing else (k-rtntitle-2).
// `days_from_today`, `reason` and the space binding of `add_routine` are evo-c1.

import { expect, test } from "bun:test";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { createThreads } from "../coordinator/threads";
import { openDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import { createRoutines } from "../reach/routines";
import { api, context, outputText } from "./conversation-fixture";
import { MockTaskController } from "./mock-tasks";
import { createTaskTools } from "./tools";

const AT = Date.parse("2026-11-05T19:00:00Z");
const QUIET = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const TEXT = "Say good morning and report the morning's news.";

const setup = async () => {
  const db = await openDb(":memory:");
  const routines = createRoutines({
    database: db.database,
    notifier: createNotifier({ database: db.database, now: () => AT, quiet: QUIET }),
    now: () => AT,
    timeZone: QUIET.timeZone,
    onStage: () => {},
  });
  const byName = (name: string) => {
    const tools = createTaskTools(new MockTaskController(), "session-1", { routines });
    type AnyTool = {
      name: string;
      description: string;
      parameters: Parameters<typeof compile>[0];
      execute(args: Record<string, unknown>, api: ToolExecutionApi, toolContext: typeof context): Promise<ToolExecutionResult>;
    };
    return (tools as readonly AnyTool[]).find((tool) => tool.name === name)!;
  };
  const row = (id: string) =>
    db.database.get<{ text: string; kind: string; status: string; enabled: number; task_json: string | null }>(
      "SELECT text, kind, status, enabled, task_json FROM ha_reminders WHERE id = ?",
      id,
    );
  return { db, routines, byName, row };
};

// Purpose: add_routine takes the model's text and the text it kept comes back in the [routine] input.
test("add_routine takes the model's text and the text it kept comes back in the [routine] input", async () => {
  const s = await setup();
  try {
    const addRoutine = s.byName("add_routine");
    // The parameters are exactly text, title, repeat, time and weekday: anything else is refused.
    const { check } = compile(addRoutine.parameters);
    expect(check({ text: TEXT, title: "早安", repeat: "daily", time: "09:00" })).toBe(true);
    expect(check({ text: TEXT, title: "早安", repeat: "weekly", time: "09:00", weekday: "mon" })).toBe(true);
    expect(check({ repeat: "daily", time: "09:00" })).toBe(false);
    expect(check({ text: TEXT, title: "早安", repeat: "daily", time: "09:00", weekday: "mon" })).toBe(true);
    expect(check({ text: TEXT, title: "早安", repeat: "once", time: "09:00", objective: "x" })).toBe(false);
    expect(check({ text: TEXT, repeat: "daily", time: "09:00" })).toBe(false);
    expect(check({ text: TEXT, title: "x".repeat(31), repeat: "daily", time: "09:00" })).toBe(false);

    const added = outputText(await addRoutine.execute(
      { text: TEXT, title: "早安", repeat: "daily", time: "09:00" },
      api("c1"),
      context,
    ));
    expect(added).toContain("every day at 09:00");
    expect(added).toContain(`"${TEXT}"`);
    expect(added).toContain("enabled");
    expect(added).toContain('title "早安"');
    expect(added).not.toContain("disabled");

    // The stored row holds the model's text, enabled, with nothing else kept (task_json NULL).
    const kept = (await s.routines.list())[0]!;
    expect(await s.row(kept.id)).toEqual({
      text: TEXT,
      kind: "task",
      status: "pending",
      enabled: 1,
      task_json: null,
    });

    // The fired occurrence's [routine] input carries the text the model kept.
    const { notifications } = await createRoutines({
      database: s.db.database,
      notifier: createNotifier({ database: s.db.database, now: () => AT + 24 * 60 * 60_000, quiet: QUIET }),
      now: () => AT + 24 * 60 * 60_000,
      timeZone: QUIET.timeZone,
      onStage: () => {},
    }).fireDue();
    expect(notifications.map((row) => [row.kind, row.taskId])).toEqual([["self_input", `routine:${kept.id}:0:${kept.dueAt}`]]);
    const input = notifications[0]!.text;
    expect(input.startsWith(`[routine ${kept.id}]`)).toBe(true);
    expect(input).toContain(`Kept as: ${TEXT}`);
  } finally {
    await s.db.close().catch(() => {});
  }
});

// Purpose: list_routines and cancel_routine answer over the same rows, and refusals name the reason.
test("list_routines and cancel_routine work over the kept rows, and refusals name the reason", async () => {
  const s = await setup();
  try {
    const call = async (name: string, args: Record<string, unknown>, id: string) =>
      outputText(await s.byName(name).execute(args, api(id), context));
    expect(await call("add_routine", { text: "x", title: "t", repeat: "weekly", time: "14:00" }, "t1"))
      .toBe("not added: a weekly routine needs a weekday (mon..sun).");
    expect(await call("add_routine", { text: "  ", title: "t", repeat: "daily", time: "14:00" }, "t2"))
      .toBe("not added: the text is empty.");
    expect(await call("add_routine", { text: "x", title: "t", repeat: "daily", time: "5pm" }, "t3"))
      .toBe("not added: 5pm is not a 24-hour HH:MM time.");
    expect(await s.routines.list()).toHaveLength(0);

    await call("add_routine", { text: "check the build", title: "t", repeat: "weekly", time: "09:00", weekday: "mon" }, "t4");
    expect(await call("list_routines", {}, "t5")).toContain("every Monday at 09:00");
    const kept = (await s.routines.list())[0]!;
    expect(await call("cancel_routine", { id: kept.id }, "t6")).toBe(`routine ${kept.id} is cancelled.`);
    expect(await call("cancel_routine", { id: "rt-404" }, "t7")).toBe("no routine has the id rt-404.");
    expect(await call("list_routines", {}, "t8")).toBe("No routines are kept yet.");
  } finally {
    await s.db.close();
  }
});

// Purpose: set_routine_title takes exactly id and title, changes only the title, and names the reason when it sets nothing (k-rtntitle-2).
test("set_routine_title changes only the title and names the reason when it sets nothing", async () => {
  const s = await setup();
  try {
    const call = async (name: string, args: Record<string, unknown>, id: string) =>
      outputText(await s.byName(name).execute(args, api(id), context));
    const { check } = compile(s.byName("set_routine_title").parameters);
    expect(check({ id: "rt-1", title: "起床曲" })).toBe(true);
    expect(check({ id: "rt-1" })).toBe(false);
    expect(check({ id: "rt-1", title: "x".repeat(31) })).toBe(false);
    expect(check({ id: "rt-1", title: "起床曲", text: "x" })).toBe(false);

    await call("add_routine", { text: TEXT, title: "t", repeat: "weekly", time: "08:05", weekday: "fri" }, "s1");
    const before = (await s.routines.list())[0]!;
    expect(await call("set_routine_title", { id: before.id, title: "周五起床曲" }, "s2"))
      .toBe(`${before.id}: title "周五起床曲", every Friday at 08:05, "${TEXT}", enabled.`);
    expect((await s.routines.list())[0]).toEqual({ ...before, title: "周五起床曲" });
    expect(await call("set_routine_title", { id: before.id, title: "  " }, "s3")).toBe("not set: the title is empty.");
    expect(await call("set_routine_title", { id: "rt-404", title: "x" }, "s4")).toBe("not set: no routine has the id rt-404.");
    await call("cancel_routine", { id: before.id }, "s5");
    expect(await call("set_routine_title", { id: before.id, title: "x" }, "s6"))
      .toBe(`not set: no routine has the id ${before.id}.`);
    expect(s.byName("list_routines").description).toContain('its title (or "no title")');
  } finally {
    await s.db.close();
  }
});

// Purpose: add_routine's description says where a routine's words go — a [routine] turn of the
// conversation `self`, whose reply nobody hears (d-routinedesc-1) — and never claims the reply is
// delivered to the owner, false since k-self-1.
test("add_routine's description names self and does not say the reply is delivered to the owner", async () => {
  const s = await setup();
  try {
    const description = s.byName("add_routine").description;
    expect(description).toContain("your own conversation self");
    expect(description).not.toContain("delivered to the owner");
    expect(description).toContain("its title (at most 30 characters)");
  } finally {
    await s.db.close();
  }
});

// Purpose: without a host the four routine tools answer instead of failing.
test("without a host the four routine tools answer instead of failing", async () => {
  const bare = (name: string) => {
    const tools = createTaskTools(new MockTaskController(), "session-1");
    type AnyTool = {
      name: string;
      execute(args: Record<string, unknown>, api: ToolExecutionApi, toolContext: typeof context): Promise<ToolExecutionResult>;
    };
    return (tools as readonly AnyTool[]).find((tool) => tool.name === name)!;
  };
  expect(outputText(await bare("add_routine").execute(
    { text: "x", title: "t", repeat: "daily", time: "14:00" },
    api("bare-1"),
    context,
  ))).toBe("Routines are not available here.");
  expect(outputText(await bare("list_routines").execute({}, api("bare-2"), context)))
    .toBe("Routines are not available here.");
  expect(outputText(await bare("cancel_routine").execute({ id: "rt-1" }, api("bare-3"), context)))
    .toBe("Routines are not available here.");
  expect(outputText(await bare("set_routine_title").execute({ id: "rt-1", title: "t" }, api("bare-4"), context)))
    .toBe("Routines are not available here.");
});

// Purpose: days_from_today and reason are in add_routine's schema (0..366 whole days, reason at
// most 300), its receipt states the exact local date, time and zone, and a past today is refused
// as past_due while daily with a day count is refused outright (evo-c1).
test("add_routine takes days_from_today and reason and echoes the local due time", async () => {
  const s = await setup();
  try {
    const addRoutine = s.byName("add_routine");
    const { check } = compile(addRoutine.parameters);
    const base = { text: TEXT, title: "t", repeat: "once", time: "09:00" };
    expect(check({ ...base, days_from_today: 0 })).toBe(true);
    expect(check({ ...base, days_from_today: 366 })).toBe(true);
    expect(check({ ...base, days_from_today: 367 })).toBe(false);
    expect(check({ ...base, days_from_today: -1 })).toBe(false);
    expect(check({ ...base, days_from_today: 1.5 })).toBe(false);
    expect(check({ ...base, reason: "x".repeat(300) })).toBe(true);
    expect(check({ ...base, reason: "x".repeat(301) })).toBe(false);
    expect(addRoutine.description).toContain("days_from_today");

    const call = async (args: Record<string, unknown>, id: string) =>
      outputText(await addRoutine.execute(args, api(id), context));
    const kept = await call({ ...base, days_from_today: 1, reason: "owner asked twice" }, "d1");
    expect(kept).toContain("once at 2026-11-06T09:00:00-05:00 (America/Toronto)");
    expect((await s.routines.list())[0]?.reason).toBe("owner asked twice");
    expect(await call({ ...base, days_from_today: 0 }, "d2")).toContain("past_due");
    expect(await call({ ...base, repeat: "daily", days_from_today: 1 }, "d3")).toContain("days_from_today");
    expect(await s.routines.list()).toHaveLength(1);
  } finally {
    await s.db.close();
  }
});

// Purpose: called inside a space, add_routine binds the routine to that space's stable key with the
// turn's seq and call id; the same call replayed returns the kept routine, and the same call with
// different parameters is a conflict (evo-c1).
test("add_routine inside a space binds it and replays by call id", async () => {
  const s = await setup();
  try {
    await s.db.database.run("INSERT INTO ha_threads (id, name, created_at) VALUES (7, 'Kitchen', 1)");
    await s.db.database.run("INSERT INTO ha_events (at, kind, conv, payload) VALUES (1, 'owner_said', 'thread:id:7', '{}')");
    const seq = (await s.db.database.get<{ seq: number }>("SELECT MAX(seq) AS seq FROM ha_events"))!.seq;
    const threads = createThreads(s.db.database);
    await threads.load();
    const tools = createTaskTools(new MockTaskController(), "session-1", { routines: s.routines, threads });
    type AnyTool = {
      name: string;
      execute(args: Record<string, unknown>, api: ToolExecutionApi, toolContext: typeof context): Promise<ToolExecutionResult>;
    };
    const addRoutine = (tools as readonly AnyTool[]).find((tool) => tool.name === "add_routine")!;
    const inside = { ...api(`${seq}:1`), conversationId: threads.conversationId("thread:id:7") };
    const args = { text: TEXT, title: "t", repeat: "once", time: "15:00", days_from_today: 1, reason: "breakfast" };
    const first = outputText(await addRoutine.execute(args, inside, context));
    const kept = (await s.routines.list())[0]!;
    expect(first).toContain(kept.id);
    expect(kept).toMatchObject({ conv: "thread:id:7", sourceSeq: seq, originCall: `${seq}:1`, planRevision: 1 });

    const replay = outputText(await addRoutine.execute(args, inside, context));
    expect(replay).toContain(kept.id);
    expect(await s.routines.list()).toHaveLength(1);
    const conflict = outputText(await addRoutine.execute({ ...args, title: "other" }, inside, context));
    expect(conflict).toContain("conflict");
    expect(await s.routines.list()).toHaveLength(1);
  } finally {
    await s.db.close();
  }
});

// Purpose: list_routines names every kept routine, not only the first ten (d-rtnall-1).
test("list_routines names all twelve ids", async () => {
  const s = await setup();
  try {
    for (let i = 0; i < 12; i += 1) {
      await s.byName("add_routine").execute(
        { text: `job ${i}`, title: `r${i}`, repeat: "daily", time: `15:${String(i).padStart(2, "0")}` },
        api(`a${i}`),
        context,
      );
    }
    const kept = await s.routines.list();
    expect(kept).toHaveLength(12);
    const text = outputText(await s.byName("list_routines").execute({}, api("l1"), context));
    for (const routine of kept) expect(text).toContain(routine.id);
  } finally {
    await s.db.close();
  }
});
