// `/routines` and its `rt:` buttons (s-routine-2): the list carries Enable/Disable/Delete bound to
// each row's enabled value, a tap applies one compare-and-swap write and edits the message into the
// fresh list, and a tap that no longer matches the row — the same Enable button twice — is answered
// as expired without touching anything.

import { expect, test } from "bun:test";
import { openDb } from "../../db/open";
import { createNotifier } from "../../reach/notify";
import { createRoutines, type Routine, type Routines } from "../../reach/routines";
import { createRoutineList, parseRoutineCallback, routineCallback } from "./telegram-routines";

const AT = Date.parse("2026-11-05T19:00:00Z");

const setup = async () => {
  const db = await openDb(":memory:");
  const routines = createRoutines({
    database: db.database,
    now: () => AT,
    timeZone: "America/Toronto",
    notifier: createNotifier({
      database: db.database, now: () => AT,
      quiet: { start: "23:00", end: "08:00", timeZone: "America/Toronto" },
    }),
    onStage: () => {},
  });
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const api = {
    call: async <T>(method: string, body: Record<string, unknown>) => {
      calls.push({ method, body });
      return { ok: true as const, result: {} as T };
    },
  };
  const list = createRoutineList({ api, routines, language: () => "en", onStage: () => {}, timeZone: "America/Toronto" });
  const add = async (over: Partial<Parameters<Routines["add"]>[0]> = {}) => {
    const result = await routines.add({
      text: "review the open changes",
      title: "review",
      repeat: "daily",
      time: "14:00",
      ...over,
    });
    if (!result.added) throw new Error(result.reason);
    return result.routine;
  };
  const cb = (data: string) => ({ id: `q-${calls.length}`, chatId: 42, fromId: 42, messageId: 7, data });
  const enabled = async (id: string) =>
    (await db.database.get<{ enabled: number }>("SELECT enabled FROM ha_reminders WHERE id = ?", id))?.enabled;
  return { db, routines, list, calls, add, cb, enabled };
};

test("routineCallback fits the byte limit and parseRoutineCallback splits the trailing flag", () => {
  expect(routineCallback("e", "rt-1", false)).toBe("rt:e:rt-1:0");
  expect(routineCallback("d", "rt-1", true)).toBe("rt:d:rt-1:1");
  expect(parseRoutineCallback("rt:e:rt-1:0")).toEqual({ op: "e", id: "rt-1", enabled: false });
  expect(parseRoutineCallback("rt:x:rt-1:1")).toEqual({ op: "x", id: "rt-1", enabled: true });
  expect(parseRoutineCallback("tk:c:t-1:3")).toBeUndefined();
  expect(parseRoutineCallback("rt:e:rt-1")).toBeUndefined();
  expect(parseRoutineCallback("rt:z:rt-1:0")).toBeUndefined();
});

// Purpose: /routines numbers each kept routine and shows its title, its schedule and its state on one line, and the buttons carry the row's number and enabled value.
test("an empty list says so, and a row's buttons carry its enabled value", async () => {
  const s = await setup();
  try {
    expect(await s.list.show()).toEqual({ text: "No routines yet." });
    const kept: Routine = await s.add();
    const answer = await s.list.show();
    expect(answer.text).toBe("Routines:\n\n1. review · Every day at 14:00 · enabled");
    expect(answer.replyMarkup).toEqual({
      inline_keyboard: [[
        { text: "1 Disable", callback_data: `rt:d:${kept.id}:1` },
        { text: "1 Delete", callback_data: `rt:x:${kept.id}:1` },
      ]],
    });
  } finally {
    await s.db.close();
  }
});

test("one Disable tap turns the row off once and Enable turns it on; a repeated button is stale", async () => {
  const s = await setup();
  try {
    const kept = await s.add();
    expect(await s.enabled(kept.id)).toBe(1);
    await s.list.onCallback(s.cb(`rt:d:${kept.id}:1`));
    expect(await s.enabled(kept.id)).toBe(0);
    // The tapped message was edited into the fresh list: Enable and Delete, bound to enabled 0.
    const edit = s.calls.find((call) => call.method === "editMessageText")!;
    expect(edit.body.reply_markup).toEqual({
      inline_keyboard: [[
        { text: "1 Enable", callback_data: `rt:e:${kept.id}:0` },
        { text: "1 Delete", callback_data: `rt:x:${kept.id}:0` },
      ]],
    });
    expect(s.calls.at(-1)).toMatchObject({ method: "answerCallbackQuery", body: { text: "Disabled." } });

    // The same Disable button again: the value already changed, so nothing is written.
    const edits = s.calls.filter((call) => call.method === "editMessageText").length;
    await s.list.onCallback(s.cb(`rt:d:${kept.id}:1`));
    expect(await s.enabled(kept.id)).toBe(0);
    expect(s.calls.filter((call) => call.method === "editMessageText")).toHaveLength(edits);
    expect(s.calls.at(-1)).toMatchObject({ method: "answerCallbackQuery", body: { text: "Expired or changed" } });

    // Enable and Delete are the same compare-and-swap; after Delete the row is gone for good.
    await s.list.onCallback(s.cb(`rt:e:${kept.id}:0`));
    expect(await s.enabled(kept.id)).toBe(1);
    await s.list.onCallback(s.cb(`rt:x:${kept.id}:1`));
    expect(await s.enabled(kept.id)).toBeUndefined();
    await s.list.onCallback(s.cb(`rt:x:${kept.id}:1`));
    expect(s.calls.at(-1)).toMatchObject({ method: "answerCallbackQuery", body: { text: "Expired or changed" } });
    expect(await s.list.show()).toEqual({ text: "No routines yet." });
  } finally {
    await s.db.close();
  }
});

// Purpose: the zh list writes each schedule in Chinese, gives each titled row one line without its text, says the state once, shows no id, and numbers rows and buttons alike (d-rtnlist-1, k-rtntitle-1).
test("the zh list writes each schedule in Chinese, says the state once, shows no id and numbers the buttons", async () => {
  const s = await setup();
  try {
    await s.add({ text: "晚安", title: "睡前", repeat: "once", time: "20:00" });
    await s.add({ title: "复查" });
    await s.add({ text: "起床", title: "起床曲", repeat: "weekly", time: "08:05", weekday: 1 });
    const zh = createRoutineList({
      api: { call: async <T>() => ({ ok: true as const, result: {} as T }) },
      routines: s.routines,
      language: () => "zh",
      timeZone: "America/Toronto",
    });
    const answer = await zh.show();
    expect(answer.text).toBe("例程：\n\n1. 睡前 · 一次 2026-11-05 20:00 · 已启用\n\n2. 复查 · 每天 14:00 · 已启用\n\n3. 起床曲 · 每周一 08:05 · 已启用");
    expect((answer.replyMarkup as { inline_keyboard: { text: string }[][] }).inline_keyboard.map((row) => row.map((button) => button.text)))
      .toEqual([["1 停用", "1 删除"], ["2 停用", "2 删除"], ["3 停用", "3 删除"]]);
  } finally {
    await s.db.close();
  }
});

// Purpose: a routine kept before titles shows its text unchanged under its schedule, a titled row beside it stays one line, and
// the row becomes one line once the agent sets its title (k-rtntitle-1, k-rtntitle-2).
test("a row kept before titles keeps its text, and a titled row beside it stays one line", async () => {
  const s = await setup();
  try {
    const old = await s.add();
    await s.db.database.run("UPDATE ha_reminders SET title = NULL WHERE id = ?", old.id);
    await s.add({ title: "wake", text: "play the wake music", repeat: "weekly", time: "08:05", weekday: 1 });
    expect((await s.list.show()).text).toBe(
      "Routines:\n\n1. Every day at 14:00 · enabled\nreview the open changes\n\n2. wake · Every Monday at 08:05 · enabled",
    );
    // Once the agent sets the old row's title, it is one line too (k-rtntitle-2).
    expect((await s.routines.setTitle(old.id, "recheck")).set).toBe(true);
    expect((await s.list.show()).text).toBe(
      "Routines:\n\n1. recheck · Every day at 14:00 · enabled\n\n2. wake · Every Monday at 08:05 · enabled",
    );
  } finally {
    await s.db.close();
  }
});

const addMany = async (s: Awaited<ReturnType<typeof setup>>, count: number) => {
  const kept: Routine[] = [];
  for (let i = 0; i < count; i += 1) {
    kept.push(await s.add({ title: `r${i + 1}`, time: `15:${String(i).padStart(2, "0")}` }));
  }
  return kept;
};

// Purpose: with more than ten routines /routines shows ten a page with a next button, and a page tap edits the message to the next page without touching any row (d-rtnall-1).
test("fourteen routines page as 1-10 with a next button, and a page tap shows 11-14 and writes nothing", async () => {
  const s = await setup();
  try {
    const kept = await addMany(s, 14);
    const first = await s.list.show();
    expect(first.text.startsWith("Routines (1–10 of 14):\n\n1. r1 ·")).toBe(true);
    expect(first.text).toContain("\n\n10. r10 ·");
    expect(first.text).not.toContain("11. r11");
    const keyboard = (first.replyMarkup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    expect(keyboard).toHaveLength(11);
    expect(keyboard.at(-1)).toEqual([{ text: "›", callback_data: "rt:p:1" }]);

    const before = await s.db.database.all("SELECT id, enabled, status FROM ha_reminders ORDER BY id");
    await s.list.onCallback(s.cb("rt:p:1"));
    const edit = s.calls.find((call) => call.method === "editMessageText")!;
    expect(edit.body.message_id).toBe(7);
    const text = edit.body.text as string;
    expect(text.startsWith("Routines (11–14 of 14):\n\n11. r11 ·")).toBe(true);
    expect(text).toContain("\n\n14. r14 ·");
    expect(text).not.toContain("10. r10");
    const next = (edit.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    expect(next).toHaveLength(5);
    expect(next[0]![0]).toEqual({ text: "11 Disable", callback_data: `rt:d:${kept[10]!.id}:1` });
    expect(next.at(-1)).toEqual([{ text: "‹", callback_data: "rt:p:0" }]);
    expect(s.calls.at(-1)).toMatchObject({ method: "answerCallbackQuery", body: { text: "" } });
    expect(await s.db.database.all("SELECT id, enabled, status FROM ha_reminders ORDER BY id")).toEqual(before);
  } finally {
    await s.db.close();
  }
});

// Purpose: deleting a row on page 2 edits the message back into page 2 of the shortened list, not page 1 (d-rtnall-1).
test("a Delete on page two leaves the message on page two of thirteen rows", async () => {
  const s = await setup();
  try {
    const kept = await addMany(s, 14);
    await s.list.onCallback(s.cb(`rt:x:${kept[11]!.id}:1`));
    expect(await s.enabled(kept[11]!.id)).toBeUndefined();
    const edit = s.calls.find((call) => call.method === "editMessageText")!;
    const text = edit.body.text as string;
    expect(text.startsWith("Routines (11–13 of 13):\n\n11. r11 ·")).toBe(true);
    expect(text).not.toContain("r12 ·");
    expect(s.calls.at(-1)).toMatchObject({ method: "answerCallbackQuery", body: { text: "Deleted." } });
  } finally {
    await s.db.close();
  }
});
