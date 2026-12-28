// Purpose: an album's items are held and answered as one turn; other messages pass at once (k-tg-richtext-1).
import { expect, test } from "bun:test";
import { createMediaGroupBatcher, MEDIA_GROUP_DEBOUNCE_MS } from "./telegram-media-group";
import type { TgMessage } from "./telegram-poll";
import { chatOver, fakeTimers, imageMessage, message, settle } from "../../../test/fixtures/telegram-chat";

const markdown = { markdown: true } as const;

const item = (messageId: number, group: string, topic?: number): TgMessage => ({
  chatId: 42,
  messageId,
  text: undefined,
  mediaGroupId: group,
  ...(topic === undefined ? {} : { topic: { id: topic } }),
});

const rig = () => {
  const timers = fakeTimers();
  const flushed: number[][] = [];
  const batcher = createMediaGroupBatcher({
    onFlush: (messages) => void flushed.push(messages.map((one) => one.messageId)),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { timers, flushed, batcher };
};

test("a message with no album passes; an album flushes once after it has been quiet", async () => {
  const { timers, flushed, batcher } = rig();
  expect(batcher.push(message())).toBe(false);
  expect(batcher.push(item(1, "g"))).toBe(true);
  await timers.advance(MEDIA_GROUP_DEBOUNCE_MS - 100);
  // A new item restarts the wait.
  expect(batcher.push(item(2, "g"))).toBe(true);
  await timers.advance(MEDIA_GROUP_DEBOUNCE_MS - 100);
  expect(flushed).toEqual([]);
  await timers.advance(100);
  expect(flushed).toEqual([[1, 2]]);
  await timers.advance(MEDIA_GROUP_DEBOUNCE_MS * 4);
  expect(flushed).toEqual([[1, 2]]);
});

test("the tenth item flushes at once, and albums of other ids or topics stay apart", async () => {
  const { timers, flushed, batcher } = rig();
  for (let id = 1; id <= 10; id += 1) batcher.push(item(id, "big"));
  expect(flushed).toEqual([[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]]);
  batcher.push(item(11, "a"));
  batcher.push(item(12, "b"));
  batcher.push(item(13, "a", 5));
  await timers.advance(MEDIA_GROUP_DEBOUNCE_MS);
  expect(flushed.slice(1)).toEqual([[11], [12], [13]]);
  batcher.push(item(14, "c"));
  batcher.flushAll();
  expect(flushed.at(-1)).toEqual([14]);
});

test("an album of two photos with a caption is one turn with both refs", async () => {
  const h = chatOver();
  h.chat.onMessage(imageMessage({ messageId: 80, text: "两张图", mediaGroupId: "album" }));
  h.chat.onMessage(imageMessage({ messageId: 81, mediaGroupId: "album" }));
  await settle();
  expect(h.script.started).toEqual([]);
  await h.timers.advance(MEDIA_GROUP_DEBOUNCE_MS);
  expect(h.script.started).toEqual(["两张图\n[image ref r1, 1 KB, image/jpeg]\n[image ref r2, 1 KB, image/jpeg]"]);
  expect(h.script.inputs[0]).toStartWith("[message_id 80]\n");
  await h.script.resolve("看到了。");
  await h.chat.idle();
  expect(h.telegram.sends).toEqual([{ text: "看到了。", options: { ...markdown, replyTo: 80 } }]);
});
