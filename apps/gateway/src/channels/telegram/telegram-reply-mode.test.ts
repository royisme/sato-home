// Purpose: the `/voicereply` menu marks the current mode, saves a tapped mode once, leaves a
// repeated, closed or expired tap without a save, and keeps every callback inside Telegram's limit.

import { expect, test } from "bun:test";
import type { VoiceNoteReply } from "../../config/schema";
import type { Lang } from "../../voice/host-lines";
import { COMMAND_MENU, HELP_COMMANDS } from "./telegram-commands";
import { createReplyModeMenu } from "./telegram-reply-mode";

type Call = { method: string; body: Record<string, unknown> };
type Button = { text: string; callback_data: string };
type Markup = { inline_keyboard: Button[][] };

function rig(start: VoiceNoteReply, language: Lang = "en") {
  const calls: Call[] = [];
  const saved: VoiceNoteReply[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  let mode = start;
  const menu = createReplyModeMenu({
    api: { call: async (method: string, body: Record<string, unknown>) => void calls.push({ method, body }) } as never,
    current: () => mode,
    save: (next) => { saved.push(next); mode = next; },
    language: () => language,
    onStage: (stage, fields) => void stages.push({ stage, fields }),
  });
  const tap = (data: string) => menu.onCallback({ id: "cb-1", chatId: 42, fromId: 42, messageId: 9, data });
  return { menu, calls, saved, stages, tap };
}

const texts = (markup: unknown) => (markup as Markup).inline_keyboard.map((row) => row.map((button) => button.text));
const data = (markup: unknown) => (markup as Markup).inline_keyboard.map((row) => row.map((button) => button.callback_data));

test("show marks the current mode, lists the three modes in order and ends with the cancel row", async () => {
  const { menu } = rig("voice");
  const answer = await menu.show();
  expect(answer.text).toBe("How a voice note is answered: Voice only\nVoice only sends text when the reply is too long or cannot be spoken.");
  expect(texts(answer.replyMarkup)).toEqual([["Text and voice"], ["✓ Voice only"], ["Text only"], ["Cancel"]]);
  expect(data(answer.replyMarkup)).toEqual([["vr:b"], ["vr:v"], ["vr:t"], ["vr:x"]]);
  for (const row of data(answer.replyMarkup)) for (const item of row) expect(new TextEncoder().encode(item).length).toBeLessThanOrEqual(64);
});

test("a tap on another mode saves it once, edits the screen, answers set and writes one stage line", async () => {
  const { calls, saved, stages, tap } = rig("text_and_voice");
  await tap("vr:v");
  expect(saved).toEqual(["voice"]);
  const edit = calls.find((call) => call.method === "editMessageText")!;
  expect(edit.body).toMatchObject({ chat_id: 42, message_id: 9 });
  expect(texts(edit.body.reply_markup)).toEqual([["Text and voice"], ["✓ Voice only"], ["Text only"], ["Cancel"]]);
  expect(calls.find((call) => call.method === "answerCallbackQuery")!.body).toEqual({ callback_query_id: "cb-1", text: "Set to: Voice only" });
  expect(stages).toEqual([{ stage: "telegram_reply_mode", fields: { mode: "voice" } }]);
});

test("a tap on the current mode does not save and answers the same line", async () => {
  const { calls, saved, tap } = rig("text");
  await tap("vr:t");
  expect(saved).toEqual([]);
  expect(calls).toEqual([{ method: "answerCallbackQuery", body: { callback_query_id: "cb-1", text: "Already set" } }]);
});

test("cancel edits to the closed line with an empty keyboard and does not save", async () => {
  const { calls, saved, tap } = rig("text");
  await tap("vr:x");
  expect(saved).toEqual([]);
  expect(calls).toEqual([{
    method: "editMessageText",
    body: { chat_id: 42, message_id: 9, text: "Closed", reply_markup: { inline_keyboard: [] } },
  }]);
});

test("an unknown vr: tap answers expired and does not save", async () => {
  const { calls, saved, tap } = rig("text");
  await tap("vr:q");
  expect(saved).toEqual([]);
  expect(calls).toEqual([{ method: "answerCallbackQuery", body: { callback_query_id: "cb-1", text: "This button has expired" } }]);
});

test("the zh lines render the header, the labels and the set answer", async () => {
  const { menu, calls, tap } = rig("text_and_voice", "zh");
  const answer = await menu.show();
  expect(answer.text).toBe("语音消息的回复方式：文字和语音\n只用语音时，回复太长或无法朗读会改发文字。");
  expect(texts(answer.replyMarkup)).toEqual([["✓ 文字和语音"], ["只用语音"], ["只用文字"], ["取消"]]);
  await tap("vr:t");
  expect(calls.find((call) => call.method === "answerCallbackQuery")!.body.text).toBe("已改为：只用文字");
});

test("COMMAND_MENU and HELP_COMMANDS.zh each hold voicereply once, before help", () => {
  for (const list of [COMMAND_MENU, HELP_COMMANDS.zh]) {
    const names = list.map((entry) => entry.command);
    expect(names.filter((name) => name === "voicereply")).toHaveLength(1);
    expect(names.indexOf("voicereply")).toBe(names.indexOf("help") - 1);
  }
});
