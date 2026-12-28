// Purpose: an owner's file (a non-picture document) reaches the turn as its caption plus the saved-file line,
// instead of the chat's fixed line; a sticker still gets the fixed line. Over the chat's fakes. Caller: `bun test`.
import { expect, test } from "bun:test";
import type { TgMessage } from "./telegram-poll";
import { CHAT_LINES } from "./telegram-lines";
import { chatOver, message, settle } from "../../../test/fixtures/telegram-chat";

const fileMessage = (over: Partial<TgMessage> = {}): TgMessage => ({
  chatId: 42,
  messageId: 77,
  text: undefined,
  document: { fileId: "d1", name: "notes.txt", mime: "text/plain", sizeBytes: 5 },
  ...over,
});

const LINE = '[file "notes.txt", 5 B, text/plain, saved at /w/downloads/77-notes.txt]';

test("a file with a caption reaches the turn as the caption and the saved-file line", async () => {
  const saved: number[] = [];
  const h = chatOver({ document: { save: async (m) => (saved.push(m.messageId), LINE) } });
  h.chat.onMessage(fileMessage({ text: "看看这个" }));
  await settle();
  expect(saved).toEqual([77]);
  expect(h.script.started).toEqual([`看看这个\n${LINE}`]);
  await h.script.resolve("好的。");
  await h.chat.idle();
  expect(h.telegram.sends.map((send) => send.text)).toEqual(["好的。"]);
});

test("a file without a caption reaches the turn as the line alone", async () => {
  const h = chatOver({ document: { save: async () => LINE } });
  h.chat.onMessage(fileMessage());
  await settle();
  expect(h.script.started).toEqual([LINE]);
  await h.script.resolve("收到。");
  await h.chat.idle();
});

test("a sticker still gets the fixed line, which now names files", async () => {
  const h = chatOver({ document: { save: async () => LINE } });
  h.chat.onMessage(message({ text: undefined }));
  await h.chat.idle();
  expect(h.telegram.sends).toEqual([{ text: CHAT_LINES.en.textOnly, options: { replyTo: 77, source: "chat" } }]);
  expect(h.script.started).toEqual([]);
});
