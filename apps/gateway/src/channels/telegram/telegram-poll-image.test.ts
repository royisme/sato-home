// The long-poll loop's pictures (`channels/telegram/telegram-poll.ts`, s-tg-16): a photo arrives as several
// sizes and the largest one is the file, a document is a picture only when its mime type says so,
// and a caption is the owner's text with the picture. The Bot API is the fake server and the seen
// file lives in a fresh temp directory per test. Caller: `bun test`.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { createTelegramApi } from "./telegram-api";
import { createTelegramPoll, type TgMessage } from "./telegram-poll";

const TOKEN = "123:SECRET-TOKEN-xyz";
const CHAT = 42;

/** Resolve when the condition holds: the loop runs on its own, so the tests wait on its effects. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 1000 && !condition(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  expect(condition(), `timed out waiting for ${what}`).toBe(true);
}

/** A fresh temp directory, so no test reads another's seen file. */
const newDir = () => mkdtempSync(join(tmpdir(), "tg-poll-image-"));

/** One photo update, as the Bot API delivers it: the same picture in three sizes. */
function photoUpdate(updateId: number, caption?: string) {
  return {
    update_id: updateId,
    message: {
      message_id: 200 + updateId,
      photo: [
        { file_id: "p-small", file_unique_id: "u1", width: 320, height: 213, file_size: 12_345 },
        { file_id: "p-large", file_unique_id: "u1", width: 1280, height: 852, file_size: 123_456 },
        { file_id: "p-medium", file_unique_id: "u1", width: 800, height: 533, file_size: 60_000 },
      ],
      ...(caption === undefined ? {} : { caption }),
      chat: { id: CHAT, type: "private" },
    },
  };
}

/** One document update; the mime type is what makes it a picture. */
function documentUpdate(updateId: number, mimeType: string, caption?: string) {
  return {
    update_id: updateId,
    message: {
      message_id: 200 + updateId,
      document: {
        file_id: "d1",
        file_unique_id: "u2",
        file_name: "shot.bin",
        mime_type: mimeType,
        file_size: 2048,
      },
      ...(caption === undefined ? {} : { caption }),
      chat: { id: CHAT, type: "private" },
    },
  };
}

/** One sticker update: a picture of its own kind, but not one the model can read. */
function stickerUpdate(updateId: number) {
  return {
    update_id: updateId,
    message: {
      message_id: 200 + updateId,
      sticker: {
        file_id: "s1",
        file_unique_id: "u3",
        type: "regular",
        width: 512,
        height: 512,
        is_animated: false,
        is_video: false,
      },
      chat: { id: CHAT, type: "private" },
    },
  };
}

/** A poll on the fake server: the messages it hands over are what the test reads. */
async function messagesOf(updates: object[]): Promise<TgMessage[]> {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    server.queue("getUpdates", { status: 200, body: { ok: true, result: updates } });
    const messages: TgMessage[] = [];
    const poll = createTelegramPoll({
      api: createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl }),
      allowedChats: [CHAT],
      handlers: { onCallback: async () => {}, onMessage: (message) => void messages.push(message) },
      seenPath: join(dir, "seen.json"),
    });
    poll.start();
    await until(() => messages.length === updates.length, "the messages");
    await poll.stop();
    return messages;
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the largest photo size is the file, and the caption is the owner's text", async () => {
  const messages = await messagesOf([photoUpdate(70, "看这个")]);
  expect(messages).toEqual([
    {
      chatId: CHAT,
      messageId: 270,
      text: "看这个",
      image: { fileId: "p-large", sizeBytes: 123_456, mime: "image/jpeg" },
    },
  ]);
});

test("a photo without a caption arrives with the picture and no text", async () => {
  const messages = await messagesOf([photoUpdate(71)]);
  expect(messages).toEqual([
    {
      chatId: CHAT,
      messageId: 271,
      text: undefined,
      image: { fileId: "p-large", sizeBytes: 123_456, mime: "image/jpeg" },
    },
  ]);
});

test("a document of an image type is a picture with its own mime type", async () => {
  const messages = await messagesOf([documentUpdate(72, "image/png", "截图")]);
  expect(messages).toEqual([
    {
      chatId: CHAT,
      messageId: 272,
      text: "截图",
      image: { fileId: "d1", sizeBytes: 2048, mime: "image/png" },
    },
  ]);
});

test("a document that is not an image is a file with its name, and a sticker is neither", async () => {
  const messages = await messagesOf([documentUpdate(73, "application/pdf", "合同"), stickerUpdate(74)]);
  expect(messages).toEqual([
    {
      chatId: CHAT,
      messageId: 273,
      text: "合同",
      document: { fileId: "d1", name: "shot.bin", mime: "application/pdf", sizeBytes: 2048 },
    },
    { chatId: CHAT, messageId: 274, text: undefined },
  ]);
});
