// The reminder tools: `to` names the conversation a due reminder is told in (k-reminderto-1).
// It defaults to the calling conversation on voice or Telegram, and is required in `self`, a thread or `chat`.
// The schema owns validation, the registration carries the exact description, and the receipt states
// `describe`'s sentence. No model runs here.

import { expect, test } from "bun:test";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import type { Conv } from "../coordinator/journal";
import { createThreads } from "../coordinator/threads";
import { openDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import { createReminders } from "../reach/reminders";
import { api, context, outputText } from "./conversation-fixture";
import { ADD_REMINDER_DESCRIPTION } from "./reminder-tools";
import { MockTaskController } from "./mock-tasks";
import { createTaskTools } from "./tools";

const tools = () => createTaskTools(new MockTaskController(), "session-1");
type AnyTool = {
  name: string;
  description: string;
  parameters: Parameters<typeof compile>[0];
  execute(args: Record<string, unknown>, api: ToolExecutionApi, toolContext: typeof context): Promise<ToolExecutionResult>;
};
const toolNamed = (list: readonly unknown[], name: string) =>
  (list as readonly AnyTool[]).find((tool) => tool.name === name)!;
// The conversation ids, from the real threads over an in-memory database with one thread open.
const threadsDb = await openDb(":memory:");
const threads = createThreads(threadsDb.database);
(await threadsDb.database.transaction((tx) => threads.open("法语", tx))).apply();
// The tool reads only `callId` and `conversationId`; the rest of the API belongs to the harness.
const apiIn = (callId: string, conv: Conv) =>
  ({ ...api(callId), conversationId: threads.conversationId(conv) }) as unknown as ToolExecutionApi;

test("the reminder tools keep, list and cancel reminders, and always give the model the current time", async () => {
  const db = await openDb(":memory:");
  const at = Date.parse("2026-11-05T19:00:00Z");
  const notifier = createNotifier({
    database: db.database,
    now: () => at,
    quiet: { start: "23:00", end: "08:00", timeZone: "America/Toronto" },
  });
  const reminders = createReminders({
    database: db.database,
    notifier,
    now: () => at,
    timeZone: "America/Toronto",
  });
  const byName = (name: string) =>
    toolNamed(createTaskTools(new MockTaskController(), "session-1", { reminders, threads }), name);

  // The host computes the date: 17:00 today in Toronto.
  const added = outputText(
    await byName("add_reminder").execute(
      { text: "call mom", days_from_today: 0, time: "17:00" },
      apiIn("c1", "telegram"),
      context,
    ),
  );
  expect(added).toContain('"call mom"');
  expect(added).toContain("2026-11-05 at 17:00");
  // The clock line is in the result.
  expect(added).toContain("Now is 2026-11-05T14:00:00-05:00 (America/Toronto).");

  const listed = outputText(await byName("list_reminders").execute({}, api("c2"), context));
  expect(listed).toContain('"call mom"');
  expect(listed).toContain("Now is 2026-11-05T14:00:00-05:00 (America/Toronto).");

  // A past time and an unreadable one are refused with a sentence, and nothing is kept.
  expect(
    outputText(
      await byName("add_reminder").execute(
        { text: "too late", days_from_today: 0, time: "09:00" },
        apiIn("c3", "telegram"),
        context,
      ),
    ),
  ).toContain("not added: that time has already passed.");
  expect(
    outputText(await byName("add_reminder").execute({ text: "later", days_from_today: 0, time: "5pm" }, api("c4"), context)),
  ).toContain("not added: 5pm is not a 24-hour HH:MM time.");
  expect(await reminders.list()).toHaveLength(1);

  const [kept] = await reminders.list();
  expect(
    outputText(await byName("cancel_reminder").execute({ id: kept!.id }, api("c5"), context)),
  ).toBe(`reminder ${kept!.id} is cancelled.`);
  expect(
    outputText(await byName("cancel_reminder").execute({ id: "rem-404" }, api("c6"), context)),
  ).toBe("no pending reminder has the id rem-404.");
  expect(outputText(await byName("list_reminders").execute({}, api("c7"), context))).toStartWith(
    "No reminders are coming up.",
  );

  const daily = outputText(await byName("add_reminder").execute(
    { text: "take pills", days_from_today: 0, time: "08:00", repeat: "daily" }, apiIn("daily", "telegram"), context,
  ));
  expect(daily).toContain("every day at 08:00");
  expect(daily).toContain("Now is");
  expect((await reminders.list())[0]).toMatchObject({ repeat: "daily", repeatTime: "08:00" });
  expect(outputText(await byName("add_reminder").execute(
    { text: "missing weekday", days_from_today: 0, time: "09:00", repeat: "weekly" }, apiIn("missing", "telegram"), context,
  ))).toContain("not added: a weekly reminder needs a weekday (mon..sun).");

  for (const weekday of ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]) {
    const weekly = outputText(await byName("add_reminder").execute(
      { text: `bins ${weekday}`, days_from_today: 0, time: "09:00", repeat: "weekly", weekday },
      apiIn(`weekly-${weekday}`, "telegram"), context,
    ));
    const kept = (await reminders.list()).find((reminder) => reminder.text === `bins ${weekday}`)!;
    const date = new Date(`${new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(kept.dueAt)}T00:00:00Z`);
    expect(kept.repeatWeekday).toBe(date.getUTCDay());
    expect(new Intl.DateTimeFormat("en", { weekday: "short", timeZone: "America/Toronto" })
      .format(kept.dueAt).toLowerCase()).toBe(weekday);
    expect(weekly).toContain(`every ${new Intl.DateTimeFormat("en", {
      weekday: "long", timeZone: "America/Toronto",
    }).format(kept.dueAt)} at 09:00`);
  }
  expect(outputText(await byName("list_reminders").execute({}, api("list-series"), context)))
    .toContain("every Monday at 09:00");
  const [series] = await reminders.list();
  expect(outputText(await byName("cancel_reminder").execute({ id: series!.id }, api("cancel-series"), context)))
    .toBe(`reminder ${series!.id} is cancelled.`);
  expect((await reminders.list()).some((reminder) => reminder.id === series!.id)).toBe(false);

  // Without a host (the mock path) the three tools still answer instead of failing.
  for (const name of ["add_reminder", "list_reminders", "cancel_reminder"]) {
    const bare = toolNamed(tools(), name);
    const args =
      name === "add_reminder" ? { text: "x", when: "2026-11-05T17:00:00-05:00" } : { id: "rem-1" };
    expect(outputText(await bare.execute(args, api("call-1"), context))).toBe(
      "Reminders are not available here.",
    );
  }
  await db.close();
});

test("add_reminder accepts page, device and telegram as to, refuses chat and self, and names the place in the receipt", async () => {
  // Purpose (k-reminderto-1): prove `to` crosses the tool into the kept row, that the schema is its one boundary, and that the registration and receipt carry the exact texts.
  const db = await openDb(":memory:");
  const at = Date.parse("2026-11-05T19:00:00Z");
  const notifier = createNotifier({
    database: db.database,
    now: () => at,
    quiet: { start: "23:00", end: "08:00", timeZone: "America/Toronto" },
  });
  const reminders = createReminders({
    database: db.database,
    notifier,
    now: () => at,
    timeZone: "America/Toronto",
  });
  const addReminder = toolNamed(
    createTaskTools(new MockTaskController(), "session-1", { reminders, threads }),
    "add_reminder",
  );

  // The registered description is the exported constant, exactly.
  expect(addReminder.description).toBe(ADD_REMINDER_DESCRIPTION);

  // The schema is the one boundary for `to`: page, device and telegram pass, anything else is refused.
  const { check } = compile(addReminder.parameters);
  expect(check({ text: "wake up", days_from_today: 1, time: "07:00", to: "device" })).toBe(true);
  expect(check({ text: "wake up", days_from_today: 1, time: "07:00", to: "telegram" })).toBe(true);
  expect(check({ text: "wake up", days_from_today: 1, time: "07:00", to: "page" })).toBe(true);
  expect(check({ text: "wake up", days_from_today: 1, time: "07:00", to: "self" })).toBe(false);
  expect(check({ text: "wake up", days_from_today: 1, time: "07:00", to: "chat" })).toBe(false);

  // `to` reaches `add` and is kept on the row; the receipt is `describe`'s sentence with the clock line.
  const receipt = outputText(
    await addReminder.execute(
      { text: "wake up", days_from_today: 1, time: "07:00", to: "device" },
      api("to-1"),
      context,
    ),
  );
  const [kept] = await reminders.list();
  expect(kept?.to).toBe("device");
  expect(receipt).toBe(`${reminders.describe(kept!)} ${reminders.nowLine()}`);
  expect(receipt).toContain(", to device.");
  await db.close();
});

test("add_reminder defaults to page or telegram when called there and requires to in self, a thread and chat", async () => {
  // Purpose (k-reminderto-2): prove a reminder kept without `to` is told in the conversation it was asked for — page and telegram keep theirs — and `self`, with no owner who asked, adds nothing.
  const db = await openDb(":memory:");
  const at = Date.parse("2026-11-05T19:00:00Z");
  const notifier = createNotifier({
    database: db.database,
    now: () => at,
    quiet: { start: "23:00", end: "08:00", timeZone: "America/Toronto" },
  });
  const reminders = createReminders({
    database: db.database,
    notifier,
    now: () => at,
    timeZone: "America/Toronto",
  });
  const addReminder = toolNamed(
    createTaskTools(new MockTaskController(), "session-1", { reminders, threads }),
    "add_reminder",
  );

  // `to: "page"` is kept and described `to page`.
  const pageReceipt = outputText(await addReminder.execute(
    { text: "stand up", days_from_today: 1, time: "07:00", to: "page" },
    apiIn("page-kept", "telegram"),
    context,
  ));
  const [pageRow] = (await reminders.list()).filter((row) => row.text === "stand up");
  expect(pageRow?.to).toBe("page");
  expect(pageReceipt).toContain(", to page.");

  // No `to`: the conversation of the call is the to, telegram and page alike.
  await addReminder.execute(
    { text: "from telegram", days_from_today: 1, time: "07:00" },
    apiIn("no-to-telegram", "telegram"),
    context,
  );
  await addReminder.execute(
    { text: "from page", days_from_today: 1, time: "07:00" },
    apiIn("no-to-page", "page"),
    context,
  );
  const rows = await reminders.list();
  expect(rows.find((row) => row.text === "from telegram")?.to).toBe("telegram");
  expect(rows.find((row) => row.text === "from page")?.to).toBe("page");

  // These conversations need an explicit destination before anything is kept.
  for (const conv of ["self", threads.keyOf("法语")!, "chat"] as const) {
    const text = `from ${conv}`;
    expect(outputText(await addReminder.execute(
      { text, days_from_today: 1, time: "07:00" },
      apiIn(`no-to-${conv}`, conv),
      context,
    ))).toBe(`not added: name where it is told when it is due (to: page, device or telegram). ${reminders.nowLine()}`);
    expect((await reminders.list()).some((row) => row.text === text)).toBe(false);
  }
  await db.close();
});
