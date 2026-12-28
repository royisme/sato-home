// The long-poll loop on grammY (`channels/telegram/telegram-poll.ts`, s-tg-18): the allowlist drop, the seen
// file across a restart and across a replayed batch, the retry that keeps the loop alive, the
// 409 conflict stop and the prompt stop while a poll hangs. The Bot API is the fake server, whose
// unqueued getUpdates answers an empty batch, and the seen file lives in a fresh temp directory
// per test. Caller: `bun test`.

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { createTelegramApi } from "./telegram-api";
import { createTelegramPoll, type TgCallback, type TgMessage } from "./telegram-poll";

const TOKEN = "123:SECRET-TOKEN-xyz";
const CHAT = 42;

/** One recorded stage: the name and the fields exactly as handed over. */
type Stage = { stage: string; fields?: Record<string, unknown> };

const recordStages = () => {
  const stages: Stage[] = [];
  return {
    stages,
    onStage: (stage: string, fields?: Record<string, unknown>) => void stages.push({ stage, fields }),
  };
};

/** Resolve when the condition holds: the loop runs on its own, so the tests wait on its effects. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 1000 && !condition(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  expect(condition(), `timed out waiting for ${what}`).toBe(true);
}

/** A fresh temp directory, so no test reads another's seen file. */
const newDir = () => mkdtempSync(join(tmpdir(), "tg-poll-"));

/** One callback update from the owner's chat; `over` varies what the drop tests change. */
function callbackUpdate(updateId: number, over: { chatId?: number; chatType?: string; fromId?: number } = {}) {
  const chatId = over.chatId ?? CHAT;
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: { id: over.fromId ?? chatId },
      data: `ap:${updateId}:a`,
      message: { message_id: 100 + updateId, chat: { id: chatId, type: over.chatType ?? "private" } },
    },
  };
}

/** One text message update; `over` varies the chat, so the allowlist has something to drop. */
function messageUpdate(
  updateId: number,
  text: string | undefined,
  over: { chatId?: number; chatType?: string } = {},
) {
  return {
    update_id: updateId,
    message: {
      message_id: 200 + updateId,
      ...(text === undefined ? {} : { text }),
      chat: { id: over.chatId ?? CHAT, type: over.chatType ?? "private" },
    },
  };
}

/** One voice-note update from the owner's chat (s-tg-6), as the Bot API delivers it. */
function voiceUpdate(updateId: number, voice: { file_id: string; duration: number; file_size?: number }) {
  return {
    update_id: updateId,
    message: {
      message_id: 200 + updateId,
      voice,
      chat: { id: CHAT, type: "private" },
    },
  };
}

/** A poll on the fake server with stages, callbacks, messages and the calls list shared. */
function startPoll(options: {
  baseUrl: string;
  seenPath: string;
  allowedChats?: number[];
  onCallback?: (callback: TgCallback) => Promise<void>;
  onMessage?: (message: TgMessage) => void;
}) {
  const { stages, onStage } = recordStages();
  const callbacks: TgCallback[] = [];
  const messages: TgMessage[] = [];
  const api = createTelegramApi({ token: TOKEN, baseUrl: options.baseUrl });
  const poll = createTelegramPoll({
    api,
    allowedChats: options.allowedChats ?? [CHAT],
    handlers: {
      onCallback: options.onCallback ?? (async (callback) => void callbacks.push(callback)),
      onMessage: options.onMessage ?? ((message) => void messages.push(message)),
    },
    seenPath: options.seenPath,
    onStage,
  });
  return { poll, api, stages, callbacks, messages };
}

test("a callback from the allowed private chat reaches onCallback once", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [callbackUpdate(10)] } });
    const { poll, callbacks } = startPoll({ baseUrl: server.baseUrl, seenPath: join(dir, "seen.json") });
    poll.start();
    await until(() => callbacks.length === 1, "the callback");
    await poll.stop();
    expect(callbacks).toEqual([
      { id: "cb-10", chatId: CHAT, fromId: CHAT, messageId: 110, data: "ap:10:a" },
    ]);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a group chat, another private chat and a callback from someone else are dropped", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    server.queue("getUpdates", {
      status: 200,
      body: {
        ok: true,
        result: [
          messageUpdate(20, "hello", { chatId: 55, chatType: "group" }),
          messageUpdate(21, "hello", { chatId: 99 }),
          callbackUpdate(22, { fromId: 77 }),
        ],
      },
    });
    const { poll, stages, callbacks, messages } = startPoll({
      baseUrl: server.baseUrl,
      seenPath: join(dir, "seen.json"),
    });
    poll.start();
    await until(() => stages.filter((stage) => stage.stage === "telegram_dropped").length === 3, "the drops");
    await poll.stop();
    expect(callbacks).toEqual([]);
    expect(messages).toEqual([]);
    // Each dropped stage says the update_id and nothing else.
    expect(stages).toEqual([
      { stage: "telegram_dropped", fields: { update_id: 20 } },
      { stage: "telegram_dropped", fields: { update_id: 21 } },
      { stage: "telegram_dropped", fields: { update_id: 22 } },
    ]);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an owner text reaches onMessage with the ids and the text, and nothing else is called", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    // A photo rides along in the same batch: its message is handed over with no text, and the
    // stage says only that there was none.
    server.queue("getUpdates", {
      status: 200,
      body: { ok: true, result: [messageUpdate(30, "可以"), messageUpdate(31, undefined)] },
    });
    const { poll, stages, callbacks, messages } = startPoll({
      baseUrl: server.baseUrl,
      seenPath: join(dir, "seen.json"),
    });
    poll.start();
    await until(() => messages.length === 2, "the two messages");
    await poll.stop();
    expect(callbacks).toEqual([]);
    expect(messages).toEqual([
      { chatId: CHAT, messageId: 230, text: "可以" },
      { chatId: CHAT, messageId: 231, text: undefined },
    ]);
    // The stages name the update and whether text was there; neither holds a body.
    expect(stages).toEqual([
      { stage: "telegram_message", fields: { update_id: 30, has_text: true, topic: null } },
      { stage: "telegram_message", fields: { update_id: 31, has_text: false, topic: null } },
    ]);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a voice message reaches onMessage with fileId, durationS and sizeBytes", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    server.queue("getUpdates", {
      status: 200,
      body: {
        ok: true,
        result: [
          voiceUpdate(32, { file_id: "f1", duration: 7, file_size: 12_345 }),
          voiceUpdate(33, { file_id: "f2", duration: 3 }),
        ],
      },
    });
    const { poll, messages } = startPoll({ baseUrl: server.baseUrl, seenPath: join(dir, "seen.json") });
    poll.start();
    await until(() => messages.length === 2, "the two voice messages");
    await poll.stop();
    // A note without file_size still arrives, with `sizeBytes: undefined` — the length check skips it.
    expect(messages).toEqual([
      { chatId: CHAT, messageId: 232, text: undefined, voice: { fileId: "f1", durationS: 7, sizeBytes: 12_345 } },
      { chatId: CHAT, messageId: 233, text: undefined, voice: { fileId: "f2", durationS: 3, sizeBytes: undefined } },
    ]);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an audio file, a video and a round video note each arrive as a file, never as a voice note", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    server.queue("getUpdates", {
      status: 200,
      body: {
        ok: true,
        result: [
          {
            update_id: 34,
            message: {
              message_id: 234,
              audio: { file_id: "a1", duration: 200, file_name: "song.mp3", mime_type: "audio/mpeg", file_size: 900_000 },
              chat: { id: CHAT, type: "private" },
            },
          },
          {
            update_id: 35,
            message: {
              message_id: 235,
              caption: "看这段",
              video: { file_id: "v1", width: 640, height: 360, duration: 9, mime_type: "video/mp4", file_size: 2_000_000 },
              chat: { id: CHAT, type: "private" },
            },
          },
          {
            update_id: 36,
            message: {
              message_id: 236,
              video_note: { file_id: "n1", length: 240, duration: 5, file_size: 300_000 },
              chat: { id: CHAT, type: "private" },
            },
          },
        ],
      },
    });
    const { poll, messages } = startPoll({ baseUrl: server.baseUrl, seenPath: join(dir, "seen.json") });
    poll.start();
    await until(() => messages.length === 3, "the three file messages");
    await poll.stop();
    expect(messages).toEqual([
      { chatId: CHAT, messageId: 234, text: undefined, document: { fileId: "a1", name: "song.mp3", mime: "audio/mpeg", sizeBytes: 900_000 } },
      { chatId: CHAT, messageId: 235, text: "看这段", document: { fileId: "v1", mime: "video/mp4", sizeBytes: 2_000_000 } },
      { chatId: CHAT, messageId: 236, text: undefined, document: { fileId: "n1", mime: "video/mp4", sizeBytes: 300_000 } },
    ]);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a callback behind a text whose turn never resolves still reaches onCallback", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    server.queue("getUpdates", {
      status: 200,
      body: { ok: true, result: [messageUpdate(35, "去修一下"), callbackUpdate(36)] },
    });
    let resolved = false;
    const never = new Promise<void>(() => {});
    const { poll, callbacks, messages } = startPoll({
      baseUrl: server.baseUrl,
      seenPath: join(dir, "seen.json"),
      // The queued turn never ends: the loop still hands over the rest of the batch.
      onMessage: (message) => {
        messages.push(message);
        void never.then(() => {
          resolved = true;
        });
      },
    });
    poll.start();
    await until(() => callbacks.length === 1, "the callback behind the text");
    await poll.stop();
    expect(resolved).toBe(false);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repeated update_id is handled once, and a restart starts with the seen file's drops", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  const seenPath = join(dir, "seen.json");
  try {
    // The first batch delivers update 10; the replay of 10 proves the seen set skips it, and the
    // fresh 11 behind it proves the replay was consumed (the queue is in order).
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [callbackUpdate(10)] } });
    const first = startPoll({ baseUrl: server.baseUrl, seenPath });
    first.poll.start();
    await until(() => first.callbacks.length === 1, "the first callback");
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [callbackUpdate(10), callbackUpdate(11)] } });
    await until(() => first.callbacks.length === 2, "the second batch");
    await first.poll.stop();
    expect(first.callbacks.map((callback) => callback.id)).toEqual(["cb-10", "cb-11"]);

    // A restart with the same seen file: a fresh grammY bot asks from offset 0 again, and the
    // replayed 10 and 11 are dropped by the seen middleware, not handled again (12 behind them
    // proves the batch was consumed).
    const callsBefore = server.calls.length;
    server.queue("getUpdates", {
      status: 200,
      body: { ok: true, result: [callbackUpdate(10), callbackUpdate(11), callbackUpdate(12)] },
    });
    const second = startPoll({ baseUrl: server.baseUrl, seenPath });
    second.poll.start();
    await until(() => second.callbacks.length === 1, "the restarted callback");
    await second.poll.stop();
    expect(second.callbacks.map((callback) => callback.id)).toEqual(["cb-12"]);
    const firstCall = server.calls.slice(callsBefore).find((call) => call.method === "getUpdates");
    expect(firstCall?.body).toMatchObject({ offset: 1, timeout: 30 });
    expect(firstCall?.body.allowed_updates).toEqual(["message", "callback_query"]);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the seen file keeps only the last 100 ids", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  const seenPath = join(dir, "seen.json");
  try {
    const updates = Array.from({ length: 105 }, (_, index) => messageUpdate(index + 1, "x"));
    server.queue("getUpdates", { status: 200, body: { ok: true, result: updates } });
    const { poll } = startPoll({ baseUrl: server.baseUrl, seenPath });
    poll.start();
    await until(() => existsSync(seenPath), "the seen file");
    await poll.stop();
    const { updateIds } = JSON.parse(readFileSync(seenPath, "utf8")) as { updateIds: number[] };
    expect(updateIds).toHaveLength(100);
    expect(updateIds[0]).toBe(6);
    expect(updateIds[99]).toBe(105);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed getUpdates is retried and the loop goes on to the next batch", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    // The 500 costs autoRetry's backoff (3 s of real time); the retry consumes the queued batch.
    server.queue("getUpdates", { status: 500, body: { ok: false, description: "Internal Server Error" } });
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [messageUpdate(37, "再来一次")] } });
    const { poll, messages } = startPoll({ baseUrl: server.baseUrl, seenPath: join(dir, "seen.json") });
    poll.start();
    // The default `until` polls for about 2 s; autoRetry's backoff is 3 s, so this waits longer.
    for (let attempt = 0; attempt < 3000 && messages.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await poll.stop();
    expect(messages).toEqual([{ chatId: CHAT, messageId: 237, text: "再来一次" }]);
    // One failed call, one retry that delivered the batch.
    expect(server.calls.filter((call) => call.method === "getUpdates").length).toBeGreaterThanOrEqual(2);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);

test("a 409 stops the loop with telegram_conflict, and no stage contains the token", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    // Telegram's own 409 words quote the URL, so the description here quotes the token: no stage
    // may carry it out. grammY rethrows a 409 at once, so one conflict is the whole story.
    server.queue("getUpdates", {
      status: 409,
      body: { ok: false, description: `Conflict: terminated by other getUpdates request ${TOKEN}` },
    });
    const { poll, stages } = startPoll({ baseUrl: server.baseUrl, seenPath: join(dir, "seen.json") });
    poll.start();
    await until(() => stages.some((stage) => stage.stage === "telegram_conflict"), "the conflict stage");
    // The loop has exited on its own; stop() still resolves.
    await poll.stop();
    expect(server.calls.filter((call) => call.method === "getUpdates")).toHaveLength(1);
    const conflict = stages.find((stage) => stage.stage === "telegram_conflict");
    expect(conflict?.fields?.message).toBe("another process is polling this bot");
    expect(JSON.stringify(stages)).not.toContain(TOKEN);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop() during a hung long poll aborts the in-flight request and returns promptly", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    // A getUpdates that never answers, as a long poll against a dead server would not.
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [] }, hang: true });
    const { poll } = startPoll({ baseUrl: server.baseUrl, seenPath: join(dir, "seen.json") });
    poll.start();
    await until(
      () => server.calls.some((call) => call.method === "getUpdates"),
      "the in-flight long poll",
    );
    const startedAt = Date.now();
    await poll.stop();
    expect(Date.now() - startedAt).toBeLessThan(5000);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a handler throw is staged as telegram_callback_failed and the loop goes on", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    // The first tap throws; the second in the same batch is still handled.
    server.queue("getUpdates", {
      status: 200,
      body: { ok: true, result: [callbackUpdate(40), callbackUpdate(41)] },
    });
    const handled: string[] = [];
    const { poll, stages } = startPoll({
      baseUrl: server.baseUrl,
      seenPath: join(dir, "seen.json"),
      onCallback: async (callback) => {
        if (callback.id === "cb-40") throw new Error("answerCallbackQuery failed");
        handled.push(callback.id);
      },
    });
    poll.start();
    await until(() => handled.length === 1, "the second callback");
    await poll.stop();
    expect(stages).toEqual([
      { stage: "telegram_callback_failed", fields: { update_id: 40, message: "answerCallbackQuery failed" } },
    ]);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the real grammY Bot against the fake Bot API (s-tg-18's acceptance) ----

test("a callback query is routed and answered on the wire", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [callbackUpdate(50)] } });
    const { poll, api, callbacks } = startPoll({
      baseUrl: server.baseUrl,
      seenPath: join(dir, "seen.json"),
      // The channel's tap handlers answer through the same api; this one does it the plain way.
      onCallback: async (callback) => {
        callbacks.push(callback);
        await api.call("answerCallbackQuery", { callback_query_id: callback.id, text: "done" });
      },
    });
    poll.start();
    await until(
      () => server.calls.some((call) => call.method === "answerCallbackQuery"),
      "the answered tap",
    );
    await poll.stop();
    const answer = server.calls.find((call) => call.method === "answerCallbackQuery");
    expect(answer?.body).toEqual({ callback_query_id: "cb-50", text: "done" });
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a text message delivered twice is handled once", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    // The same update id in two batches: the second delivery is dropped by the seen middleware.
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [messageUpdate(60, "只说一次")] } });
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [messageUpdate(60, "只说一次")] } });
    const { poll, messages, stages } = startPoll({ baseUrl: server.baseUrl, seenPath: join(dir, "seen.json") });
    poll.start();
    await until(
      () => server.calls.filter((call) => call.method === "getUpdates").length >= 3,
      "the replayed batch",
    );
    await poll.stop();
    expect(messages).toEqual([{ chatId: CHAT, messageId: 260, text: "只说一次" }]);
    expect(stages).toEqual([{ stage: "telegram_message", fields: { update_id: 60, has_text: true, topic: null } }]);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reply_to_message carries quote text first, else text, else caption, and byBot from from.is_bot", async () => {
  // Purpose: prove telegram-poll reads reply_to_message and quote.text into TgMessage.replyTo with fallback to text and caption.
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    server.queue("getUpdates", {
      status: 200,
      body: {
        ok: true,
        result: [
          {
            update_id: 70,
            message: {
              message_id: 270,
              text: "停掉它",
              chat: { id: CHAT, type: "private" },
              reply_to_message: { message_id: 50, text: "full bot text", caption: "bot caption", from: { is_bot: true } },
              quote: { text: "quoted part" },
            },
          },
          {
            update_id: 71,
            message: {
              message_id: 271,
              text: "改一下",
              chat: { id: CHAT, type: "private" },
              reply_to_message: { message_id: 51, caption: "photo caption", from: { is_bot: true } },
            },
          },
          {
            update_id: 72,
            message: {
              message_id: 272,
              text: "刚才那句",
              chat: { id: CHAT, type: "private" },
              reply_to_message: { message_id: 52, from: { is_bot: false } },
            },
          },
        ],
      },
    });
    const { poll, messages } = startPoll({ baseUrl: server.baseUrl, seenPath: join(dir, "seen.json") });
    poll.start();
    await until(() => messages.length === 3, "three reply messages");
    await poll.stop();
    expect(messages[0]?.replyTo).toEqual({ messageId: 50, text: "quoted part", byBot: true });
    expect(messages[1]?.replyTo).toEqual({ messageId: 51, text: "photo caption", byBot: true });
    expect(messages[2]?.replyTo).toEqual({ messageId: 52, text: undefined, byBot: false });
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a topic message carries its topic, a reply to the topic's creation is no reply, a non-topic message has none, and the stage holds the id only (k-tgtopic-1)", async () => {
  // Purpose: prove the poll reads `message_thread_id` only with `is_topic_message`, takes the name from `forum_topic_created`, sets no replyTo for the creation message, puts the tapped message's topic on a callback, and logs the topic id, never its name.
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    const chat = { id: CHAT, type: "private" };
    // Bot API 9.3 shapes: a topic's creation (a service message), a message in it whose reply_to_message is that
    // creation, a reply to the bot in the topic, a `message_thread_id` with no `is_topic_message`, and a tap in the topic.
    server.queue("getUpdates", {
      status: 200,
      body: {
        ok: true,
        result: [
          { update_id: 70, message: { message_id: 270, chat, message_thread_id: 270, is_topic_message: true, forum_topic_created: { name: "法语", icon_color: 7322096 } } },
          { update_id: 71, message: { message_id: 271, chat, text: "Bonjour", message_thread_id: 270, is_topic_message: true, reply_to_message: { message_id: 270, chat, forum_topic_created: { name: "法语", icon_color: 7322096 } } } },
          { update_id: 72, message: { message_id: 272, chat, text: "et ça ?", message_thread_id: 270, is_topic_message: true, reply_to_message: { message_id: 265, chat, text: "Salut", from: { is_bot: true } } } },
          { update_id: 73, message: { message_id: 273, chat, text: "main", message_thread_id: 265 } },
          { update_id: 74, callback_query: { id: "cb-74", from: { id: CHAT }, data: "ag:0:0", message: { message_id: 280, chat, message_thread_id: 270, is_topic_message: true } } },
          { update_id: 75, callback_query: { id: "cb-75", from: { id: CHAT }, data: "ag:0:0", message: { message_id: 281, chat } } },
        ],
      },
    });
    const { poll, stages, callbacks, messages } = startPoll({ baseUrl: server.baseUrl, seenPath: join(dir, "seen.json") });
    poll.start();
    await until(() => messages.length === 4 && callbacks.length === 2, "the four messages and two taps");
    await poll.stop();
    expect(messages).toEqual([
      { chatId: CHAT, messageId: 270, text: undefined, topic: { id: 270, name: "法语", created: true } },
      { chatId: CHAT, messageId: 271, text: "Bonjour", topic: { id: 270, name: "法语" } },
      { chatId: CHAT, messageId: 272, text: "et ça ?", replyTo: { messageId: 265, text: "Salut", byBot: true }, topic: { id: 270 } },
      { chatId: CHAT, messageId: 273, text: "main" },
    ]);
    expect(callbacks.map((callback) => callback.topic)).toEqual([270, undefined]);
    expect(stages.filter((entry) => entry.stage === "telegram_message")).toEqual([
      { stage: "telegram_message", fields: { update_id: 70, has_text: false, topic: 270 } },
      { stage: "telegram_message", fields: { update_id: 71, has_text: true, topic: 270 } },
      { stage: "telegram_message", fields: { update_id: 72, has_text: true, topic: 270 } },
      { stage: "telegram_message", fields: { update_id: 73, has_text: true, topic: null } },
    ]);
    expect(JSON.stringify(stages)).not.toContain("法语");
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
// Purpose: a rich_message with no text, and an album's media_group_id, reach onMessage (k-tg-richtext-1).
test("a rich message's words and an album id reach onMessage", async () => {
  const server = startFakeTelegram();
  const dir = newDir();
  try {
    const rich = { blocks: [{ type: "heading", text: "News" }, { type: "paragraph", text: [{ type: "bold", text: "big" }, " day"] }] };
    server.queue("getUpdates", {
      status: 200,
      body: {
        ok: true,
        result: [
          { update_id: 60, message: { message_id: 260, rich_message: rich, chat: { id: CHAT, type: "private" } } },
          {
            update_id: 61,
            message: {
              message_id: 261,
              media_group_id: "album-1",
              photo: [{ file_id: "p1", width: 10, height: 10 }],
              reply_to_message: { message_id: 5, rich_message: { blocks: [{ type: "paragraph", text: "earlier" }] } },
              chat: { id: CHAT, type: "private" },
            },
          },
        ],
      },
    });
    const { poll, messages } = startPoll({ baseUrl: server.baseUrl, seenPath: join(dir, "seen.json") });
    poll.start();
    await until(() => messages.length === 2, "the two messages");
    await poll.stop();
    expect(messages[0]).toEqual({ chatId: CHAT, messageId: 260, text: "News\n\nbig day" });
    expect(messages[1]).toEqual({
      chatId: CHAT,
      messageId: 261,
      text: undefined,
      image: { fileId: "p1", mime: "image/jpeg" },
      replyTo: { messageId: 5, text: "earlier", byBot: false },
      mediaGroupId: "album-1",
    });
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
