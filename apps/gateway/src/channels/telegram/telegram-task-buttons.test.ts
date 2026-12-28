// Real SQLite controller and fake Bot API: taps cannot bypass the revision transaction.
import { expect, spyOn, test } from "bun:test";
import { readHistory } from "../../agent/history";
import { SqliteTaskController } from "../../agent/tasks";
import { openDb } from "../../db/open";
import type { TaskHandle } from "../../executor/types";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { createTelegram } from "./telegram";
import { createTelegramApi } from "./telegram-api";
import { createTaskButtons, parseTaskCallback, taskCallback, tasksAnswer } from "./telegram-task-buttons";

const CHAT = 42;
const ZONE = "America/Toronto";
const START = Date.parse("2026-11-05T17:30:00Z");

/** `threadTopic`: the live topic of task `t-1`'s thread, absent for a task in main (k-tgtopic-1, k-threadtext-1). */
const rig = async (threadTopic?: number) => {
  const server = startFakeTelegram();
  const db = await openDb(":memory:");
  for (const [id, state, revision] of [
    ["t-1", "running", 3], ["t-2", "completed", 5], ["t-3", "cancel_requested", 4],
  ] as const) {
    await db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance,
        state, revision, created_at) VALUES (?, 'demo', ?, ?, '[]', '[]', ?, ?, ?)`,
      id, id, id === "t-1" ? "Fix the login test" : id, state, revision, START,
    );
  }
  let applied = 0;
  const handle: TaskHandle = {
    events: (async function* () {})(), sessionId: undefined,
    steer: async () => {}, answer: () => {}, cancel: async () => { applied += 1; },
  };
  const controller = new SqliteTaskController({
    database: db.database, root: "/tmp", now: () => START + 60_000,
    launch: async () => {}, handles: new Map([["t-1", handle]]),
  });
  const cancel = spyOn(controller, "cancel");
  const view = spyOn(controller, "view");
  const telegram = createTelegram({ token: "test-token", allowedChats: [CHAT], baseUrl: server.baseUrl })!;
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const buttons = createTaskButtons({
    api: createTelegramApi({ token: "test-token", baseUrl: server.baseUrl }),
    telegram, database: db.database, controller,
    history: (now) => readHistory(db.database, now, ZONE, "/tmp"),
    now: () => START + 60_000, timeZone: ZONE, language: () => "zh",
    topic: async (taskId) =>
      threadTopic === undefined || taskId !== "t-1" ? undefined : { conv: "thread:french", id: threadTopic },
    onStage: (stage, fields) => { stages.push({ stage, fields }); },
  });
  let nextTap = 0;
  /** `topic`: the topic of the tapped message, absent when the tap came from main. */
  const tap = async (data: string, topic?: number) => {
    const id = `cb-${++nextTap}`;
    await buttons.onCallback({ id, chatId: CHAT, fromId: CHAT, messageId: 5, data, ...(topic === undefined ? {} : { topic }) });
    expect(server.calls.filter((call) => call.method === "answerCallbackQuery"
      && call.body.callback_query_id === id)).toHaveLength(1);
  };
  return {
    server, db, controller, buttons, tap, cancel, view, stages,
    applied: () => applied,
    row: () => db.database.get<{ state: string; revision: number }>(
      "SELECT state, revision FROM ha_tasks WHERE id = 't-1'"),
    async close() {
      cancel.mockRestore(); view.mockRestore();
      await db.close(); server.stop();
    },
  };
};

const answers = (server: ReturnType<typeof startFakeTelegram>) =>
  server.calls.filter((call) => call.method === "answerCallbackQuery").map((call) => call.body.text);
const sends = (server: ReturnType<typeof startFakeTelegram>) =>
  server.calls.filter((call) => call.method === "sendMessage");
const EXPIRED = "已过期或已结束";

test("Detail on every row; Cancel only while running, with the revision from view", async () => {
  const h = await rig();
  try {
    const answer = await h.buttons.show();
    // Every living entry is its card text (s-prog-4), the number on its first line; the finished
    // row keeps its line.
    expect(answer.text).toBe(
      "1. ▶ 运行中 · 1 分钟\nFix the login test\n2. 12:30 completed t-2\n3. ⏳ 正在取消 · 1 分钟\nt-3",
    );
    expect(answer.replyMarkup).toEqual({ inline_keyboard: [
      [{ text: "1 详情", callback_data: "tk:d:t-1" }, { text: "1 取消", callback_data: "tk:c:t-1:3" }],
      [{ text: "2 详情", callback_data: "tk:d:t-2" }],
      [{ text: "3 详情", callback_data: "tk:d:t-3" }],
    ] });
    expect(h.view.mock.calls).toEqual([["t-1"]]);
  } finally { await h.close(); }
});

test("current revision cancels once and sends the same threaded line as the callback answer", async () => {
  const h = await rig();
  try {
    await h.tap("tk:c:t-1:3");
    expect(h.cancel).toHaveBeenCalledWith("t-1", "owner tapped Cancel on Telegram", 3);
    expect(await h.row()).toEqual({ state: "cancel_requested", revision: 4 });
    expect(h.applied()).toBe(1);
    expect(sends(h.server)).toHaveLength(1);
    expect(sends(h.server)[0]!.body).toMatchObject({
      text: "已请求取消 · t-1", reply_parameters: { message_id: 5 },
    });
    expect(answers(h.server)).toEqual(["已请求取消 · t-1"]);
    expect(h.stages).toEqual([{ stage: "telegram_task_cancel", fields: { task: "t-1", outcome: "cancel_requested" } }]);
  } finally { await h.close(); }
});

test("older revision answers Expired and leaves the persisted row unchanged", async () => {
  const h = await rig();
  try {
    const before = await h.row();
    await h.tap("tk:c:t-1:1");
    expect(await h.row()).toEqual(before);
    expect(h.applied()).toBe(0);
    expect(answers(h.server)).toEqual([EXPIRED]);
    expect(sends(h.server)).toHaveLength(0);
  } finally { await h.close(); }
});

test("two sequential taps cancel once; two overlapping taps claim once", async () => {
  for (const overlapping of [false, true]) {
    const h = await rig();
    try {
      if (overlapping) await Promise.all([h.tap("tk:c:t-1:3"), h.tap("tk:c:t-1:3")]);
      else { await h.tap("tk:c:t-1:3"); await h.tap("tk:c:t-1:3"); }
      expect(h.applied()).toBe(1);
      expect(h.cancel).toHaveBeenCalledTimes(overlapping ? 1 : 2);
      expect(answers(h.server)).toContain(EXPIRED);
      expect(sends(h.server)).toHaveLength(1);
    } finally { await h.close(); }
  }
});

test("invalid kind, invalid revision and unknown ids each answer Expired exactly once", async () => {
  const h = await rig();
  try {
    for (const data of ["tk:c:t-1:x", "tk:z:t-1", "tk:c:missing:1", "tk:d:missing"]) await h.tap(data);
    expect(answers(h.server)).toEqual([EXPIRED, EXPIRED, EXPIRED, EXPIRED]);
    expect(sends(h.server)).toHaveLength(0);
    expect(h.cancel).toHaveBeenCalledTimes(1);
  } finally { await h.close(); }
});

test("Detail rereads rows and builds a fresh cancel binding; terminal detail has only Refresh", async () => {
  const h = await rig();
  try {
    await h.db.database.run("UPDATE ha_tasks SET revision = 9 WHERE id = 't-1'");
    await h.tap("tk:d:t-1");
    expect(sends(h.server)[0]!.body).toMatchObject({
      text: expect.stringContaining("t-1"), reply_parameters: { message_id: 5 },
      reply_markup: { inline_keyboard: [[{ callback_data: "tk:r:t-1" }, { callback_data: "tk:c:t-1:9" }]] },
    });
    await h.tap("tk:d:t-2");
    expect(sends(h.server)[1]!.body.reply_markup).toEqual({ inline_keyboard: [[{ text: "🔄 刷新", callback_data: "tk:r:t-2" }]] });
    expect(answers(h.server)).toEqual(["", ""]);
    expect(h.cancel).not.toHaveBeenCalled();
  } finally { await h.close(); }
});

// Purpose: a thread's task sends its detail and its cancel line to its own topic, and replies to the
// tapped message only when the tap was in that topic too (k-threadtext-1).
test("a tap in main for a thread's task goes to its topic and replies to nothing", async () => {
  const h = await rig(10);
  try {
    // `/tasks` ran in main: the detail goes to topic 10, and no reply names a message of main.
    await h.tap("tk:d:t-1");
    expect(sends(h.server)[0]!.body).toMatchObject({ message_thread_id: 10 });
    expect(sends(h.server)[0]!.body.reply_parameters).toBeUndefined();
    // The same tap inside topic 10 carries both.
    await h.tap("tk:d:t-1", 10);
    expect(sends(h.server)[1]!.body).toMatchObject({
      message_thread_id: 10, reply_parameters: { message_id: 5 },
    });
    // The cancel line follows the same rule.
    await h.tap("tk:c:t-1:3");
    expect(sends(h.server)[2]!.body).toMatchObject({ message_thread_id: 10, text: "已请求取消 · t-1" });
    expect(sends(h.server)[2]!.body.reply_parameters).toBeUndefined();
  } finally { await h.close(); }
});

test("a handle-less needs_attention task reports Cancelled", async () => {
  const h = await rig();
  try {
    await h.db.database.run("UPDATE ha_tasks SET state = 'needs_attention' WHERE id = 't-2'");
    await h.tap("tk:c:t-2:5");
    expect(answers(h.server)).toEqual(["已取消 · t-2"]);
    expect(sends(h.server)[0]!.body.text).toBe("已取消 · t-2");
  } finally { await h.close(); }
});

test("callback byte limit and parser; empty list keeps its empty-day answer", () => {
  const id = crypto.randomUUID();
  expect(taskCallback("d", id)).toBe(`tk:d:${id}`);
  expect(parseTaskCallback(taskCallback("c", id, 999999)!)).toEqual({ kind: "c", taskId: id, revision: 999999 });
  expect(taskCallback("d", "中".repeat(20))).toBeUndefined();
  expect(taskCallback("c", "x".repeat(80), 12)).toBeUndefined();
  for (const data of ["ap:c:t-1:1", "tk:c:t-1", "tk:d:", "tk:c:t-1:-1", "tk:c:t-1:x"]) {
    expect(parseTaskCallback(data)).toBeUndefined();
  }
  expect(tasksAnswer([], new Map(), START, ZONE, "en")).toEqual({
    text: "No tasks today.", replyMarkup: { inline_keyboard: [] },
  });
  const tasks = Array.from({ length: 12 }, (_, index) => ({
    id: `t-${index}`, title: `task ${index}`, agent: "claude", status: "running",
    startedAt: START + index * 60_000, durationMs: null, costUsd: null, summary: null, verdicts: [],
  }));
  const listed = tasksAnswer(tasks, new Map(), START + 12 * 60_000, ZONE, "en");
  // Ten numbered entries, one per task (a living entry is its two-line card, s-prog-4).
  expect(listed.text.split("\n").filter((line) => /^\d+\. /.test(line))).toHaveLength(10);
  expect(listed.text.split("\n")).toHaveLength(20);
  expect(listed.text.split("\n")[0]).toBe("1. ▶ running · 1 min");
  expect(listed.text.split("\n")[1]).toBe("task 11");
});

test("Refresh edits the tapped detail in place with fresh rows and a fresh Cancel revision (k-tg-cards-1)", async () => {
  // Purpose: `tk:r:<id>` never sends a new message; it edits `cb.messageId`, and an unchanged detail is a toast, not an error.
  const h = await rig();
  try {
    await h.db.database.run("UPDATE ha_tasks SET revision = 7 WHERE id = 't-1'");
    await h.tap("tk:r:t-1");
    const edits = h.server.calls.filter((call) => call.method === "editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.body).toMatchObject({
      chat_id: CHAT, message_id: 5, text: expect.stringContaining("t-1"),
      reply_markup: { inline_keyboard: [[{ callback_data: "tk:r:t-1" }, { callback_data: "tk:c:t-1:7" }]] },
    });
    expect((edits[0]!.body.entities as { type: string }[]).map((entity) => entity.type)).toContain("code");
    expect(sends(h.server)).toHaveLength(0);
    h.server.queue("editMessageText", { status: 400, body: { ok: false, description: "Bad Request: message is not modified" } });
    await h.tap("tk:r:t-1");
    await h.tap("tk:r:missing");
    expect(answers(h.server)).toEqual(["已刷新", "没有变化", EXPIRED]);
    expect(h.cancel).not.toHaveBeenCalled();
  } finally { await h.close(); }
});

test("cardMarkup: Detail and Cancel while the task lives, an empty keyboard once it is over (k-tg-cards-1)", async () => {
  // Purpose: the live card's buttons are bound to the current revision and stripped at the end.
  const h = await rig();
  try {
    const row = { id: "t-1", title: "x", agent: "claude", status: "running", startedAt: START, durationMs: null, costUsd: null, summary: null, verdicts: [] };
    expect(await h.buttons.cardMarkup(row)).toEqual({ inline_keyboard: [[
      { text: "详情", callback_data: "tk:d:t-1" }, { text: "取消", callback_data: "tk:c:t-1:3" },
    ]] });
    expect(await h.buttons.cardMarkup({ ...row, id: "t-2", status: "completed" })).toEqual({ inline_keyboard: [] });
    expect(parseTaskCallback("tk:r:t-1")).toEqual({ kind: "r", taskId: "t-1" });
    expect(taskCallback("r", "t-1")).toBe("tk:r:t-1");
  } finally { await h.close(); }
});
