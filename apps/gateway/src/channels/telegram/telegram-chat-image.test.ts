// Purpose: pictures reach the controller as text refs, using the real queue and downloader over fake I/O.
import { expect, test } from "bun:test";
import { CHAT_LINES, IMAGE_LINES } from "./telegram-lines";
import { chatOver, imageMessage, message, settle, typingCalls } from "../../../test/fixtures/telegram-chat";

const markdown = { markdown: true } as const;
const REF_LINE = "[image ref r1, 1 KB, image/jpeg]";
const PICTURE_BYTES = new Uint8Array([1, 2, 3]);

test("a photo with a caption reaches a text-only turn; bytes stay in the ref store", async () => {
  const h = chatOver();
  h.chat.onMessage(imageMessage({ text: "看这个" }));
  await settle();
  expect(h.script.started).toEqual([`看这个\n${REF_LINE}`]);
  expect(h.imageRefs.get("r1")).toEqual({ data: PICTURE_BYTES, mime: "image/jpeg" });
  expect(typingCalls(h.api)).toHaveLength(1);
  await h.script.resolve("是登录页。");
  await h.chat.idle();
  expect(h.telegram.sends).toEqual([{ text: "是登录页。", options: { ...markdown, replyTo: 77 } }]);
  expect(h.voiceReplies).toEqual([]);
});

test("a photo without a caption reaches the turn as a ref line", async () => {
  const h = chatOver();
  h.chat.onMessage(imageMessage());
  await settle();
  expect(h.script.started).toEqual([REF_LINE]);
  await h.script.resolve("这是白天的公园。");
  await h.chat.idle();
  expect(h.telegram.sends).toEqual([{ text: "这是白天的公园。", options: { ...markdown, replyTo: 77 } }]);
});

test("a photo waits behind a running text turn", async () => {
  const h = chatOver();
  h.chat.onMessage(message({ messageId: 76, text: "第一个" }));
  await settle();
  h.chat.onMessage(imageMessage({ messageId: 77, text: "看这个" }));
  await settle(8);
  expect(h.script.started).toEqual(["第一个"]);
  await h.script.resolve("一");
  await settle(8);
  expect(h.script.started).toEqual(["第一个", `看这个\n${REF_LINE}`]);
  await h.script.resolve("是登录页。");
  await h.chat.idle();
  expect(h.telegram.sends.map((send) => send.options?.replyTo)).toEqual([76, 77]);
});

test("a sticker still gets the fixed line without a turn", async () => {
  const h = chatOver();
  h.chat.onMessage(message({ text: undefined }));
  await h.chat.idle();
  expect(h.telegram.sends).toEqual([{ text: CHAT_LINES.en.textOnly, options: { replyTo: 77, source: "chat" } }]);
  expect(h.script.started).toEqual([]);
  expect(typingCalls(h.api)).toHaveLength(0);
});

test("an oversize photo gets the fixed refusal and creates no ref", async () => {
  const h = chatOver();
  h.chat.onMessage(imageMessage({ image: { fileId: "f1", sizeBytes: 5 * 1024 * 1024 + 1, mime: "image/jpeg" } }));
  await h.chat.idle();
  expect(h.telegram.sends).toEqual([{ text: IMAGE_LINES.en.tooBig, options: { replyTo: 77, source: "image" } }]);
  expect(h.script.started).toEqual([]);
  expect(h.imageRefs.get("r1")).toBeUndefined();
});

test("photos no longer depend on the controller's image modality", async () => {
  const h = chatOver(); // No controller modality check exists: ask_role reads the ref.
  h.chat.onMessage(imageMessage());
  await settle();
  expect(h.script.started).toEqual([REF_LINE]);
  expect(h.telegram.sends).toEqual([]);
  await h.script.resolve("read through vision");
  await h.chat.idle();
});

test("a photo caption and a reply of approve it remain ordinary turn text", async () => {
  const h = chatOver();
  h.chat.onMessage(imageMessage({ text: "可以" }));
  await h.script.resolve("approve it");
  await h.chat.idle();
  expect(h.script.started).toEqual([`可以\n${REF_LINE}`]);
  expect(h.telegram.sends).toEqual([{ text: "approve it", options: { ...markdown, replyTo: 77 } }]);
  expect(h.aborts).toEqual([]);
});

test("neither turn text nor logged stages contain the image payload", async () => {
  const h = chatOver();
  h.chat.onMessage(imageMessage({ text: "看这个" }));
  await h.script.resolve("是登录页。");
  await h.chat.idle();
  const recorded = JSON.stringify({ turns: h.script.started, stages: h.stages });
  expect(recorded).not.toContain(Buffer.from(PICTURE_BYTES).toString("base64"));
  expect(recorded).not.toContain('"type":"image"');
});
