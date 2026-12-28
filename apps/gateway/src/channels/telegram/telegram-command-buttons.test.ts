// Purpose: the `/status` controls (`telegram-command-buttons.ts`, k-tg-cards-1): Refresh edits the tapped
// answer in place (an unchanged one is a toast, a refused span set is resent plain), Tasks and
// Approvals run their commands in the tapped topic, and no tap approves anything (K9). The Bot API
// is the fake server (`test/fixtures/fake-telegram.ts`); the status read and the runner are fakes.
// Caller: `bun test`.

import { expect, test } from "bun:test";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import type { Conv } from "../../coordinator/journal";
import type { SendTopic } from "./telegram";
import { createTelegramApi } from "./telegram-api";
import { createCommandButtons, statusKeyboard } from "./telegram-command-buttons";

const CHAT = 42;

const rig = () => {
  const server = startFakeTelegram();
  const runs: { command: string; messageId: number; at: { conv: Conv; topic?: SendTopic } }[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  let pending = 1;
  const buttons = createCommandButtons({
    api: createTelegramApi({ token: "test-token", baseUrl: server.baseUrl }),
    status: async () => ({ text: "Status\nTasks: 1 running, 0 waiting\n▶ running · 2 min\nFix it", pending }),
    run: async (command, messageId, at) => void runs.push({ command, messageId, at }),
    at: async (topic) => (topic === undefined ? { conv: "telegram" } : { conv: "thread:french", topic: { conv: "thread:french", id: topic } }),
    language: () => "en",
    onStage: (stage, fields) => void stages.push({ stage, fields }),
  });
  let next = 0;
  const tap = async (data: string, topic?: number) => {
    const id = `cb-${++next}`;
    await buttons.onCallback({ id, chatId: CHAT, fromId: CHAT, messageId: 8, data, ...(topic === undefined ? {} : { topic }) });
    expect(server.calls.filter((call) => call.method === "answerCallbackQuery" && call.body.callback_query_id === id)).toHaveLength(1);
  };
  return {
    server, runs, stages, tap,
    set pending(value: number) { pending = value; },
    answers: () => server.calls.filter((call) => call.method === "answerCallbackQuery").map((call) => call.body.text),
    edits: () => server.calls.filter((call) => call.method === "editMessageText"),
  };
};

test("statusKeyboard shows Approvals only while one is pending", () => {
  expect(statusKeyboard("en", 0)).toEqual({ inline_keyboard: [[
    { text: "🔄 Refresh", callback_data: "cmd:status" }, { text: "Tasks", callback_data: "cmd:tasks" },
  ]] });
  expect(statusKeyboard("zh", 2)).toEqual({ inline_keyboard: [[
    { text: "🔄 刷新", callback_data: "cmd:status" }, { text: "任务", callback_data: "cmd:tasks" }, { text: "审批", callback_data: "cmd:approvals" },
  ]] });
});

test("cmd:status edits the tapped answer in place with its spans and keyboard; not modified is a toast", async () => {
  const h = rig();
  try {
    await h.tap("cmd:status");
    expect(h.edits()).toHaveLength(1);
    expect(h.edits()[0]!.body).toMatchObject({
      chat_id: CHAT, message_id: 8, text: "Status\nTasks: 1 running, 0 waiting\n▶ running · 2 min\nFix it",
      entities: [{ type: "bold", offset: 0, length: 6 }, { type: "bold", offset: 35, length: 17 }],
      reply_markup: statusKeyboard("en", 1),
    });
    h.server.queue("editMessageText", { status: 400, body: { ok: false, description: "Bad Request: message is not modified" } });
    await h.tap("cmd:status");
    // A refused span set: the same text plain once.
    h.pending = 0;
    h.server.queue("editMessageText", { status: 400, body: { ok: false, description: "Bad Request: can't parse entities" } });
    await h.tap("cmd:status");
    const [refused, plain] = h.edits().slice(2);
    const { entities: _spans, ...rest } = refused!.body;
    expect(plain!.body).toEqual(rest);
    expect(plain!.body.reply_markup).toEqual(statusKeyboard("en", 0));
    expect(h.answers()).toEqual(["Updated", "No changes", "Updated"]);
    expect(h.stages).toEqual([{ stage: "telegram_format_fallback", fields: { reason: "telegram_400" } }]);
    expect(h.server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(0);
  } finally { h.server.stop(); }
});

test("cmd:tasks and cmd:approvals run their commands in the tapped topic and approve nothing", async () => {
  const h = rig();
  try {
    await h.tap("cmd:tasks");
    await h.tap("cmd:approvals", 10);
    expect(h.runs).toEqual([
      { command: "tasks", messageId: 8, at: { conv: "telegram" } },
      { command: "approvals", messageId: 8, at: { conv: "thread:french", topic: { conv: "thread:french", id: 10 } } },
    ]);
    // Only the toasts and the runner's own sends: no approval call, no edit.
    expect(h.server.calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "answerCallbackQuery"]);
    expect(h.answers()).toEqual(["", ""]);
  } finally { h.server.stop(); }
});

test("an unknown cmd: tap is answered as expired and runs nothing", async () => {
  const h = rig();
  try {
    await h.tap("cmd:approve");
    expect(h.runs).toEqual([]);
    expect(h.answers()).toEqual(["Expired or already over"]);
  } finally { h.server.stop(); }
});
