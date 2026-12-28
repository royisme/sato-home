// Reminders (`ha_reminders`, docs/second-brain.md section 3): one row per reminder, fired by the
// host's 30 s loop into a notification row, never a Pi task per reminder. Against an in-memory
// database and a pinned clock. Caller: `bun test`.

import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db/open";
import { createNotifier } from "./notify";
import {
  createReminders,
  localDateTime,
  REMINDER_LIST_CAP,
  REMINDER_PENDING_CAP,
  REMINDER_TEXT_CAP,
  dueAt,
} from "./reminders";

const QUIET = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const TZ = QUIET.timeZone;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 14:00 EST on a Thursday, outside quiet hours. */
const AFTERNOON = Date.parse("2026-11-05T19:00:00Z");

const setup = async (path = ":memory:") => {
  const db = await openDb(path);
  let at = AFTERNOON;
  const notifier = createNotifier({ database: db.database, now: () => at, quiet: QUIET });
  const reminders = createReminders({ database: db.database, notifier, now: () => at, timeZone: TZ });
  return {
    db,
    notifier,
    reminders,
    setAt(ms: number) {
      at = ms;
    },
  };
};

type Setup = Awaited<ReturnType<typeof setup>>;

const added = async (s: Setup, text: string, offsetMs: number) => {
  const result = await s.reminders.add(text, AFTERNOON + offsetMs);
  if (!result.added) throw new Error(`refused: ${result.reason}`);
  return result.reminder;
};

test("a reminder is kept pending with its text and due time, and listed soonest first", async () => {
  const s = await setup();
  const late = await added(s, "  call   mom  ", 2 * HOUR);
  const soon = await added(s, "take the pills", 1 * HOUR);
  expect(late).toMatchObject({ text: "call mom", dueAt: AFTERNOON + 2 * HOUR, status: "pending" });
  expect((await s.reminders.list()).map((one) => one.id)).toEqual([soon.id, late.id]);
  await s.db.close();
});

test("an add is refused with a reason: empty, too long, past, too far, unreadable, or a full list", async () => {
  const s = await setup();
  expect(await s.reminders.add("   ", AFTERNOON + HOUR)).toEqual({
    added: false,
    reason: "the reminder is empty.",
  });
  expect(await s.reminders.add("x".repeat(REMINDER_TEXT_CAP + 1), AFTERNOON + HOUR)).toMatchObject({
    added: false,
    reason: `a reminder is at most ${REMINDER_TEXT_CAP} characters; this one is ${REMINDER_TEXT_CAP + 1}.`,
  });
  expect(await s.reminders.add("call mom", AFTERNOON)).toEqual({
    added: false,
    reason: "that time has already passed.",
  });
  expect(await s.reminders.add("call mom", AFTERNOON + 367 * DAY)).toEqual({
    added: false,
    reason: "a reminder is at most a year ahead.",
  });
  expect(await s.reminders.add("call mom", Number.NaN)).toEqual({
    added: false,
    reason: "the time is not a date.",
  });
  // The cap is the pending rows, not every row ever written.
  for (let n = 0; n < REMINDER_PENDING_CAP; n += 1) await added(s, `note ${n}`, HOUR + n * MINUTE);
  expect(await s.reminders.add("one more", AFTERNOON + HOUR)).toEqual({
    added: false,
    reason: `there are already ${REMINDER_PENDING_CAP} reminders waiting; cancel one first.`,
  });
  // A cancelled row makes room again.
  const [first] = await s.reminders.list();
  expect(await s.reminders.cancel(first!.id)).toBe(true);
  expect(
    await s.db.database.get("SELECT COUNT(*) AS n FROM ha_reminders WHERE status = 'pending'"),
  ).toEqual({ n: REMINDER_PENDING_CAP - 1 });
  expect((await s.reminders.add("one more", AFTERNOON + HOUR)).added).toBe(true);
  await s.db.close();
});

test("routine rows stay out of reminder lists, cancellation and the pending cap", async () => {
  const s = await setup();
  try {
    const reminder = await added(s, "call mom", HOUR);
    const routineId = `rt-${crypto.randomUUID()}`;
    await s.db.database.run(
      `INSERT INTO ha_reminders (id, text, due_at, created_at, kind)
       VALUES (?, 'review changes', ?, ?, 'task')`,
      routineId, AFTERNOON + HOUR, AFTERNOON,
    );
    expect((await s.reminders.list()).map((row) => row.id)).toEqual([reminder.id]);
    expect(await s.reminders.cancel(routineId)).toBe(false);
    for (let n = 1; n < REMINDER_PENDING_CAP; n++) {
      expect((await s.reminders.add(`note ${n}`, AFTERNOON + HOUR)).added).toBe(true);
    }
    expect((await s.reminders.add("over cap", AFTERNOON + HOUR)).added).toBe(false);
    expect(await s.db.database.get("SELECT status FROM ha_reminders WHERE id = ?", routineId))
      .toEqual({ status: "pending" });
  } finally { await s.db.close(); }
});

test("cancel drops one pending reminder and answers false for anything else", async () => {
  const s = await setup();
  const reminder = await added(s, "call mom", HOUR);
  expect(await s.reminders.cancel("rem-nope")).toBe(false);
  expect(await s.reminders.cancel(reminder.id)).toBe(true);
  // A cancelled reminder is not listed and never fires, and a second cancel changes nothing.
  expect(await s.reminders.list()).toEqual([]);
  expect(await s.reminders.cancel(reminder.id)).toBe(false);
  s.setAt(AFTERNOON + 2 * HOUR);
  expect(await s.reminders.fireDue()).toEqual([]);
  await s.db.close();
});

test("fireDue turns a due reminder into a reminder notification, once, and says nothing before its time", async () => {
  const s = await setup();
  const reminder = await added(s, "call mom", HOUR);

  // Not yet due: nothing is fired, nothing is enqueued.
  expect(await s.reminders.fireDue()).toEqual([]);
  expect(await s.notifier.list()).toEqual([]);

  s.setAt(AFTERNOON + HOUR);
  const fired = await s.reminders.fireDue();
  expect(fired).toHaveLength(1);
  expect(fired[0]).toMatchObject({
    taskId: `reminder:${reminder.id}`,
    kind: "reminder",
    text: "Reminder: call mom",
  });
  // The row is the durable record: fired, with its moment, and the notification row is the same one.
  const row = await s.db.database.get("SELECT status, fired_at FROM ha_reminders WHERE id = ?", reminder.id);
  expect(row).toEqual({ status: "fired", fired_at: AFTERNOON + HOUR });
  const queued = await s.notifier.get(fired[0]!.id);
  expect(queued).toMatchObject({
    kind: "reminder",
    priority: 2,
    status: "pending",
    taskId: `reminder:${reminder.id}`,
  });

  // A second call in the same tick, and a call a day later, fire nothing: once means once.
  expect(await s.reminders.fireDue()).toEqual([]);
  s.setAt(AFTERNOON + 2 * DAY);
  expect(await s.reminders.fireDue()).toEqual([]);
  expect(await s.notifier.list()).toHaveLength(1);
  await s.db.close();
});

test("a reminder fired before a restart is not fired again after it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-reminders-"));
  const path = join(directory, "homeagent.sqlite");
  try {
    const first = await setup(path);
    const reminder = await added(first, "call mom", HOUR);
    first.setAt(AFTERNOON + HOUR);
    expect(await first.reminders.fireDue()).toHaveLength(1);
    await first.db.close();

    const second = await setup(path);
    second.setAt(AFTERNOON + HOUR);
    expect(await second.reminders.fireDue()).toEqual([]);
    expect(await second.notifier.list()).toHaveLength(1);
    const row = await second.db.database.get(
      "SELECT status, fired_at FROM ha_reminders WHERE id = ?",
      reminder.id,
    );
    expect(row).toEqual({ status: "fired", fired_at: AFTERNOON + HOUR });
    await second.db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a reminder merges with nothing: it keeps its own row next to a task's result", async () => {
  const s = await setup();
  await added(s, "call mom", MINUTE);
  s.setAt(AFTERNOON + MINUTE);
  const [reminderRow] = await s.reminders.fireDue();
  // A task's completion and a reminder are two things to say, even for the same synthetic task id.
  await s.notifier.enqueue({
    id: "n-task",
    taskId: `reminder:${reminderRow!.taskId.replace("reminder:", "")}`,
    revision: 1,
    kind: "completed",
    priority: 2,
    text: "done",
  });
  expect((await s.notifier.list("pending")).map((row) => row.id)).toEqual([reminderRow!.id, "n-task"]);
  expect((await s.notifier.get(reminderRow!.id))?.mergedInto).toBeUndefined();
  await s.db.close();
});

test("list shows the ten soonest, and the clock line is the owner's local time with its offset", async () => {
  const s = await setup();
  for (let n = 0; n < REMINDER_LIST_CAP + 2; n += 1) await added(s, `note ${n}`, HOUR + n * MINUTE);
  const listed = await s.reminders.list();
  expect(listed).toHaveLength(REMINDER_LIST_CAP);
  expect(listed[0]!.text).toBe("note 0");
  expect(s.reminders.nowLine()).toBe("Now is 2026-11-05T14:00:00-05:00 (America/Toronto).");
  expect(s.reminders.describe(listed[0]!)).toBe(
    `${listed[0]!.id}: 2026-11-05 at 15:00, "note 0".`,
  );
  await s.db.close();
});

test("the local date-time helper reads the zone's wall clock, not UTC's", () => {
  // 23:30 UTC is the same evening in Toronto, and already Friday in UTC for a 03:00 UTC instant.
  expect(localDateTime(Date.parse("2026-11-06T03:30:00Z"), TZ)).toBe("2026-11-05T22:30:00-05:00");
  // A zone on UTC has no offset to print.
  expect(localDateTime(Date.parse("2026-11-06T03:30:00Z"), "UTC")).toBe("2026-11-06T03:30:00+00:00");
});


test("dueAt computes the day and the zone offset itself", () => {
  const now = Date.parse("2026-11-05T23:30:00Z"); // 18:30 on 2026-11-05 in Toronto
  expect(dueAt(now, 1, "09:00", "America/Toronto")).toBe(Date.UTC(2026, 10, 6, 14, 0));
  expect(dueAt(now, 0, "19:00", "America/Toronto")).toBe(Date.UTC(2026, 10, 6, 0, 0));
  // Across the end of daylight saving (2026-11-01 is behind us; 2027-03-14 starts it).
  expect(dueAt(Date.parse("2027-03-13T15:00:00Z"), 1, "09:00", "America/Toronto")).toBe(
    Date.UTC(2027, 2, 14, 13, 0),
  );
});

test("a daily series fires on three days, stays one pending row, and counts once toward the cap", async () => {
  const s = await setup();
  const result = await s.reminders.add("take pills", s.reminders.dueAt(0, "08:00"), "daily");
  if (!result.added) throw new Error(result.reason);
  expect(s.reminders.describe(result.reminder)).toContain("every day at 08:00");
  expect(result.reminder.dueAt).toBe(s.reminders.dueAt(1, "08:00"));
  expect(result.reminder).toMatchObject({ repeat: "daily", repeatTime: "08:00" });

  for (let day = 0; day < 3; day++) {
    const [pending] = await s.reminders.list();
    s.setAt(pending!.dueAt);
    // Two callers can read the same due row before either transaction claims it.
    const fired = (await Promise.all([s.reminders.fireDue(), s.reminders.fireDue()])).flat();
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ kind: "reminder", text: "Reminder: take pills" });
    expect(await s.db.database.get("SELECT status, due_at, fired_at FROM ha_reminders WHERE id = ?", result.reminder.id)).toEqual({
      status: "pending", due_at: s.reminders.dueAt(1, "08:00"), fired_at: pending!.dueAt,
    });
    expect(await s.reminders.fireDue()).toEqual([]);
  }
  expect(await s.notifier.list()).toHaveLength(3);
  expect(await s.db.database.get("SELECT COUNT(*) AS n FROM ha_reminders")).toEqual({ n: 1 });
  for (let n = 1; n < REMINDER_PENDING_CAP; n++) {
    expect((await s.reminders.add(`note ${n}`, s.reminders.dueAt(1, "09:00"))).added).toBe(true);
  }
  expect(await s.reminders.add("over cap", s.reminders.dueAt(1, "09:00"))).toMatchObject({ added: false });
  await s.db.close();
});

test("a weekly series first fires on its weekday and schedules that weekday again", async () => {
  const s = await setup();
  const result = await s.reminders.add("put bins out", s.reminders.dueAt(0, "09:00"), "weekly", 1);
  if (!result.added) throw new Error(result.reason);
  expect(s.reminders.describe(result.reminder)).toContain("every Monday at 09:00");
  expect(new Intl.DateTimeFormat("en", { timeZone: TZ, weekday: "long" }).format(result.reminder.dueAt)).toBe("Monday");
  s.setAt(result.reminder.dueAt - MINUTE);
  expect(await s.reminders.fireDue()).toEqual([]);
  s.setAt(result.reminder.dueAt);
  expect(await s.reminders.fireDue()).toHaveLength(1);
  expect((await s.reminders.list())[0]).toMatchObject({
    id: result.reminder.id, status: "pending", repeatWeekday: 1, dueAt: result.reminder.dueAt + 7 * DAY,
  });
  s.setAt(result.reminder.dueAt + DAY);
  expect(await s.reminders.fireDue()).toEqual([]);
  s.setAt(result.reminder.dueAt + 7 * DAY);
  expect(await s.reminders.fireDue()).toHaveLength(1);
  await s.db.close();
});

test("daily 08:00 stays local across Toronto's 2027-03-14 spring-forward", async () => {
  const s = await setup();
  s.setAt(Date.parse("2027-03-13T07:00:00-05:00"));
  const result = await s.reminders.add("breakfast", s.reminders.dueAt(0, "08:00"), "daily");
  if (!result.added) throw new Error(result.reason);
  s.setAt(result.reminder.dueAt);
  expect(await s.reminders.fireDue()).toHaveLength(1);
  const [spring] = await s.reminders.list();
  expect(localDateTime(spring!.dueAt, TZ)).toBe("2027-03-14T08:00:00-04:00");
  expect(spring!.dueAt - result.reminder.dueAt).toBe(23 * HOUR);
  s.setAt(spring!.dueAt);
  expect(await s.reminders.fireDue()).toHaveLength(1);
  expect(localDateTime((await s.reminders.list())[0]!.dueAt, TZ)).toBe("2027-03-15T08:00:00-04:00");
  await s.db.close();
});

test("a five-hour outage skips a stale occurrence, logs once, and schedules the next", async () => {
  const s = await setup();
  const result = await s.reminders.add("stretch", s.reminders.dueAt(0, "15:00"), "daily");
  if (!result.added) throw new Error(result.reason);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    s.setAt(result.reminder.dueAt + 5 * HOUR);
    expect(await s.reminders.fireDue()).toEqual([]);
    expect(await s.notifier.list()).toEqual([]);
    const [next] = await s.reminders.list();
    expect(next).toMatchObject({ status: "pending", dueAt: s.reminders.dueAt(1, "15:00") });
    expect(next!.firedAt).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain(`reminder_missed ${JSON.stringify({
      id: result.reminder.id, due_at: result.reminder.dueAt, next_due_at: next!.dueAt,
    })}`);
    expect(await s.reminders.fireDue()).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    s.setAt(next!.dueAt);
    expect(await s.reminders.fireDue()).toHaveLength(1);
  } finally {
    log.mockRestore();
    await s.db.close();
  }
});

test("an outage spanning several weeks advances directly without replaying missed runs", async () => {
  const s = await setup();
  const result = await s.reminders.add("weekly review", s.reminders.dueAt(0, "09:00"), "weekly", 1);
  if (!result.added) throw new Error(result.reason);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    s.setAt(result.reminder.dueAt + 21 * DAY + 5 * HOUR);
    expect(await s.reminders.fireDue()).toEqual([]);
    expect(await s.notifier.list()).toEqual([]);
    expect((await s.reminders.list())[0]!.dueAt).toBe(result.reminder.dueAt + 28 * DAY);
    expect(log).toHaveBeenCalledTimes(1);
  } finally {
    log.mockRestore();
    await s.db.close();
  }
});

test("exactly one hour late still fires, and cancelling a fired series stops future runs", async () => {
  const s = await setup();
  const result = await s.reminders.add("water plants", s.reminders.dueAt(0, "15:00"), "daily");
  if (!result.added) throw new Error(result.reason);
  s.setAt(result.reminder.dueAt + HOUR);
  expect(await s.reminders.fireDue()).toHaveLength(1);
  const [next] = await s.reminders.list();
  expect(await s.reminders.cancel(result.reminder.id)).toBe(true);
  s.setAt(next!.dueAt);
  expect(await s.reminders.fireDue()).toEqual([]);
  expect(await s.reminders.list()).toEqual([]);
  expect(await s.notifier.list()).toHaveLength(1);
  await s.db.close();
});

test("a series advances only when its notification commits, and stays quiet at night", async () => {
  const s = await setup();
  const result = await s.reminders.add("night reminder", s.reminders.dueAt(0, "23:30"), "daily");
  if (!result.added) throw new Error(result.reason);
  s.setAt(result.reminder.dueAt);
  const enqueue = spyOn(s.notifier, "enqueue").mockRejectedValueOnce(new Error("enqueue failed"));
  await expect(s.reminders.fireDue()).rejects.toThrow("enqueue failed");
  enqueue.mockRestore();
  expect((await s.reminders.list())[0]!.dueAt).toBe(result.reminder.dueAt);
  expect(await s.notifier.list()).toEqual([]);
  const [fired] = await s.reminders.fireDue();
  expect((await s.notifier.get(fired!.id))?.status).toBe("queued_quiet");
  expect((await s.reminders.list())[0]!.dueAt).toBe(s.reminders.dueAt(1, "23:30"));
  await s.db.close();
});

test("dueAt refuses an unreadable time and a day count that is not a whole number", () => {
  const now = Date.parse("2026-11-05T23:30:00Z");
  expect(dueAt(now, 1, "5pm", "America/Toronto")).toBeNaN();
  expect(dueAt(now, 1, "24:00", "America/Toronto")).toBeNaN();
  expect(dueAt(now, 1.5, "09:00", "America/Toronto")).toBeNaN();
  expect(dueAt(now, -1, "09:00", "America/Toronto")).toBeNaN();
});

test("a reminder kept with to fires a row whose conv is that conversation, and one kept without to a row with no conv", async () => {
  // Purpose: prove the conversation the agent named for a reminder (k-reminderto-1) reaches the fired notification row, and a reminder kept without one changes nothing.
  const s = await setup();
  const named = await s.reminders.add("wake up", s.reminders.dueAt(0, "15:00"), undefined, undefined, "device");
  if (!named.added) throw new Error(named.reason);
  const plain = await added(s, "call mom", HOUR);
  s.setAt(AFTERNOON + HOUR);
  const fired = await s.reminders.fireDue();
  expect(fired).toHaveLength(2);
  // `conv` is a column of the row, not a field of the payload: read the stored rows back.
  const stored = await Promise.all(fired.map((row) => s.notifier.get(row.id)));
  const convOf = (text: string) => stored.find((row) => row?.text === text)?.conv;
  expect(convOf("Reminder: wake up")).toBe("device");
  expect(convOf("Reminder: call mom")).toBeUndefined();
  // The kept reminder reads its `to` back, and its id, task, kind, priority and text are as before.
  expect(
    await s.db.database.get("SELECT text, repeat, status, conv FROM ha_reminders WHERE id = ?", named.reminder.id),
  ).toEqual({ text: "wake up", repeat: "once", status: "fired", conv: "device" });
  await s.db.close();
});

test("a daily reminder keeps to on its second occurrence", async () => {
  // Purpose: prove a series keeps the conversation the agent named for every occurrence (k-reminderto-1).
  const s = await setup();
  const result = await s.reminders.add("wake up", s.reminders.dueAt(0, "15:00"), "daily", undefined, "device");
  if (!result.added) throw new Error(result.reason);
  for (let occurrence = 0; occurrence < 2; occurrence++) {
    const [pending] = await s.reminders.list();
    s.setAt(pending!.dueAt);
    const [fired] = await s.reminders.fireDue();
    expect((await s.notifier.get(fired!.id))?.conv).toBe("device");
  }
  // The row itself still names the conversation for the occurrence to come.
  expect((await s.reminders.list())[0]).toMatchObject({ to: "device", repeat: "daily" });
  await s.db.close();
});

test("describe states to and is unchanged without it", async () => {
  // Purpose: prove the receipt and list lines state where a reminder is told, exactly when the agent named a place (k-reminderto-1).
  const s = await setup();
  const named = await s.reminders.add("wake up", s.reminders.dueAt(0, "07:00"), "daily", undefined, "device");
  if (!named.added) throw new Error(named.reason);
  expect(s.reminders.describe(named.reminder)).toBe(
    `${named.reminder.id}: every day at 07:00, "wake up", to device.`,
  );
  const plain = await added(s, "call mom", HOUR);
  expect(s.reminders.describe(plain)).toBe(`${plain.id}: 2026-11-05 at 15:00, "call mom".`);
  await s.db.close();
});

test("a due page reminder enqueues a row with conv page, and one added with no to fires as before", async () => {
  // Purpose (k-reminderto-2): prove the store's new `page` value reaches the fired row, and a row
  // kept with no `to`, as rows before k-reminderto-2 were, fires unchanged on the old path.
  const s = await setup();
  const named = await s.reminders.add("wake up", s.reminders.dueAt(0, "15:00"), undefined, undefined, "page");
  if (!named.added) throw new Error(named.reason);
  const plain = await added(s, "call mom", HOUR);
  s.setAt(AFTERNOON + HOUR);
  const fired = await s.reminders.fireDue();
  expect(fired).toHaveLength(2);
  // `conv` is a column of the row, not a field of the payload: read the stored rows back.
  const stored = await Promise.all(fired.map((row) => s.notifier.get(row.id)));
  const convOf = (text: string) => stored.find((row) => row?.text === text)?.conv;
  expect(convOf("Reminder: wake up")).toBe("page");
  expect(convOf("Reminder: call mom")).toBeUndefined();
  // The kept reminder reads its `to` back, and its id, task, kind, priority and text are as before.
  expect(
    await s.db.database.get("SELECT text, repeat, status, conv FROM ha_reminders WHERE id = ?", named.reminder.id),
  ).toEqual({ text: "wake up", repeat: "once", status: "fired", conv: "page" });
  await s.db.close();
});
