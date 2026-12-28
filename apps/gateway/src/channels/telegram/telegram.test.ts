// Purpose: the Telegram channel (`channels/telegram/telegram.ts`, architecture 9): chunked sends with the reply markup
// on the last chunk, one queue per chat, the per-chat cooldown after a long 429, and the allowlist
// parsing. The Bot API is the fake server (`test/fixtures/fake-telegram.ts`), which records every
// request's start and end; a fake clock pins the cooldown and a fake sleep would record waits.
// Caller: `bun test`.

import { expect, spyOn, test } from "bun:test";
import type { MessageEntity } from "grammy/types";
import { marked } from "marked";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { createTelegram, parseAllowedChats, type Telegram } from "./telegram";

const TOKEN = "123:SECRET-TOKEN-xyz";
const CHAT = 42;

/** 5000 characters as 100-character lines: two chunks when split on the line break. */
const LONG_TEXT = Array.from({ length: 50 }, () => "x".repeat(100)).join("\n");

test("a send goes to allowedChats[0] and only there, chunk by chunk", async () => {
  const server = startFakeTelegram();
  try {
    const telegram = createTelegram({
      token: TOKEN,
      allowedChats: [CHAT, 99],
      baseUrl: server.baseUrl,
    }) as Telegram;
    const result = await telegram.send("hello");
    expect(result).toEqual({ ok: true, messageIds: [1] });
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]).toMatchObject({ method: "sendMessage", body: { chat_id: CHAT, text: "hello" } });
    expect(server.calls[0]!.body).not.toHaveProperty("entities");
  } finally {
    server.stop();
  }
});

test("a long text is sent as one message per chunk, the reply markup on the last chunk only", async () => {
  const server = startFakeTelegram();
  try {
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl }) as Telegram;
    const result = await telegram.send(LONG_TEXT, { replyMarkup: { inline_keyboard: [] } });
    expect(result).toEqual({ ok: true, messageIds: [1, 2] });
    expect(server.calls).toHaveLength(2);
    expect(server.calls[0]!.body.text).toHaveLength(4039);
    expect(server.calls[1]!.body.text).toHaveLength(1009);
    expect("reply_markup" in server.calls[0]!.body).toBe(false);
    expect(server.calls[1]!.body.reply_markup).toEqual({ inline_keyboard: [] });
  } finally {
    server.stop();
  }
});

test("two concurrent sends to one chat reach the server in order and never overlap", async () => {
  const server = startFakeTelegram();
  try {
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl }) as Telegram;
    await Promise.all([telegram.send("first"), telegram.send("second")]);
    expect(server.calls.map((call) => call.body.text)).toEqual(["first", "second"]);
    for (let index = 0; index + 1 < server.calls.length; index += 1) {
      expect(server.calls[index]!.endedAt).toBeLessThanOrEqual(server.calls[index + 1]!.startedAt);
    }
  } finally {
    server.stop();
  }
});

test("a 429 with retry_after 30 fails at once, and the next send within 30 s fails on the cooldown without calling the server", async () => {
  const server = startFakeTelegram();
  try {
    let clock = 0;
    const telegram = createTelegram({
      token: TOKEN,
      allowedChats: [CHAT],
      baseUrl: server.baseUrl,
      now: () => clock,
    }) as Telegram;
    server.queue("sendMessage", {
      status: 429,
      body: { ok: false, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } },
    });
    expect(await telegram.send("one")).toEqual({
      ok: false,
      reason: "HTTP 429: Too Many Requests: retry after 30",
    });
    expect(server.calls).toHaveLength(1);

    // Ten seconds in, the cooldown still holds and the server is not even asked.
    clock = 10_000;
    expect(await telegram.send("two")).toEqual({
      ok: false,
      reason: `cooldown until ${new Date(30_000).toISOString()}`,
    });
    expect(server.calls).toHaveLength(1);
  } finally {
    server.stop();
  }
});

test("no result reason, stage field or thrown error contains the token", async () => {
  const server = startFakeTelegram();
  try {
    // A 500 first, so a retry stage is recorded too, then Telegram's own words quote the token.
    server.queue("sendMessage", { status: 500, body: { ok: false, description: "Internal Server Error" } });
    server.queue("sendMessage", {
      status: 401,
      body: { ok: false, description: `Unauthorized: bad token ${TOKEN}` },
    });
    const stages: string[] = [];
    const telegram = createTelegram({
      token: TOKEN,
      allowedChats: [CHAT],
      baseUrl: server.baseUrl,
      sleep: async () => {},
      onStage: (stage, fields) => stages.push(JSON.stringify({ stage, fields })),
    }) as Telegram;
    const result = await telegram.send("hello");
    expect(result).toEqual({ ok: false, reason: "HTTP 401: Unauthorized: bad token [redacted]" });

    const recorded = [...stages, JSON.stringify(result)].join("\n");
    expect(recorded).not.toContain(TOKEN);
    expect(recorded).toContain("[redacted]");
  } finally {
    server.stop();
  }
});

test("replyTo threads the first chunk only, as reply_parameters with allow_sending_without_reply", async () => {
  const server = startFakeTelegram();
  try {
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl }) as Telegram;
    // A short text is one chunk: it carries the reply. A long one proves the reply never repeats.
    expect(await telegram.send("one line", { replyTo: 7 })).toEqual({ ok: true, messageIds: [1] });
    expect(await telegram.send(LONG_TEXT, { replyTo: 7 })).toEqual({ ok: true, messageIds: [2, 3] });
    const sent = server.calls.filter((call) => call.method === "sendMessage");
    expect(sent).toHaveLength(3);
    expect(sent[0]!.body.reply_parameters).toEqual({ message_id: 7, allow_sending_without_reply: true });
    expect(sent[1]!.body.reply_parameters).toEqual({ message_id: 7, allow_sending_without_reply: true });
    expect("reply_parameters" in sent[2]!.body).toBe(false);
  } finally {
    server.stop();
  }
});

test("Markdown sends entities, never a parse mode, while onSent keeps the original", async () => {
  const server = startFakeTelegram();
  try {
    const seen: string[] = [];
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl, onSent: (full) => void seen.push(full) })!;
    expect((await telegram.send("**hi**", { markdown: true, source: "test" })).ok).toBe(true);
    expect(server.calls[0]!.body).toEqual({ chat_id: CHAT, text: "hi", entities: [{ type: "bold", offset: 0, length: 2 }] });
    expect(server.calls[0]!.body).not.toHaveProperty("parse_mode");
    expect(seen).toEqual(["**hi**"]);
    await telegram.send("**host**");
    expect(server.calls[1]!.body).toEqual({ chat_id: CHAT, text: "**host**" });
    await telegram.send("plain", { markdown: true });
    expect(server.calls[2]!.body).not.toHaveProperty("entities");
  } finally {
    server.stop();
  }
});

test("a formatted 400 retries the same text plain once, then continues the chunks", async () => {
  const server = startFakeTelegram();
  try {
    server.queue("sendMessage", { status: 400, body: { ok: false, description: "Bad Request: can't parse entities" } });
    const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl, onStage: (stage, fields) => void stages.push({ stage, fields }) })!;
    const result = await telegram.send("**" + "x".repeat(5000) + "**", {
      markdown: true, replyTo: 7, silent: true, topic: { conv: "thread:test", id: 10 }, replyMarkup: { inline_keyboard: [] },
    });
    expect(result).toEqual({ ok: true, messageIds: [1, 2] });
    expect(server.calls).toHaveLength(3);
    const first = server.calls[0]!.body;
    const { entities, ...plain } = first;
    expect(entities).toEqual([{ type: "bold", offset: 0, length: 4096 }]);
    expect(server.calls[1]!.body).toEqual(plain);
    expect(server.calls[2]!.body).toMatchObject({ text: "x".repeat(904), entities: [{ type: "bold", offset: 0, length: 904 }], reply_markup: { inline_keyboard: [] } });
    expect(server.calls[2]!.body).not.toHaveProperty("reply_parameters");
    for (const { body } of server.calls) {
      expect(body).toMatchObject({ message_thread_id: 10, disable_notification: true });
      expect(body).not.toHaveProperty("parse_mode");
    }
    expect(stages).toEqual([{ stage: "telegram_format_fallback", fields: { reason: "telegram_400" } }]);
  } finally {
    server.stop();
  }
});

test("5000 bold characters send two chunks with entities inside each text", async () => {
  const server = startFakeTelegram();
  try {
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl })!;
    expect((await telegram.send("**" + "x".repeat(5000) + "**", { markdown: true })).ok).toBe(true);
    expect(server.calls).toHaveLength(2);
    expect(server.calls.map((call) => call.body.text)).toEqual(["x".repeat(4096), "x".repeat(904)]);
    for (const { body } of server.calls) {
      // The fake server records the JSON payload emitted by grammY's real raw API.
      const entities = body.entities as MessageEntity[];
      expect(entities).toEqual([{ type: "bold", offset: 0, length: String(body.text).length }]);
      expect(body).not.toHaveProperty("parse_mode");
    }
  } finally {
    server.stop();
  }
});

test("a lexer failure sends original chunks plain and logs one content-free fallback", async () => {
  const server = startFakeTelegram();
  const lexer = spyOn(marked, "lexer").mockImplementation(() => { throw new Error("private text"); });
  try {
    const stages: object[] = [];
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl, onStage: (stage, fields) => void stages.push({ stage, fields }) })!;
    expect((await telegram.send("**hi**", { markdown: true })).ok).toBe(true);
    expect(server.calls[0]!.body).toEqual({ chat_id: CHAT, text: "**hi**" });
    expect(stages).toEqual([{ stage: "telegram_format_fallback", fields: { reason: "format_failed" } }]);
  } finally {
    lexer.mockRestore();
    server.stop();
  }
});

test("parseAllowedChats keeps the integers and drops the rest", () => {
  expect(parseAllowedChats("123, -456,abc")).toEqual([123, -456]);
  expect(parseAllowedChats(undefined)).toEqual([]);
  expect(parseAllowedChats("")).toEqual([]);
});

test("without a token or an allowed chat there is no channel", () => {
  expect(createTelegram({ token: undefined, allowedChats: [CHAT] })).toBeUndefined();
  expect(createTelegram({ token: "", allowedChats: [CHAT] })).toBeUndefined();
  expect(createTelegram({ token: TOKEN, allowedChats: [] })).toBeUndefined();
});

test("sendFile cuts the caption at 1024 characters", async () => {
  const server = startFakeTelegram();
  try {
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl }) as Telegram;
    const file = { name: "r.md", bytes: new Uint8Array(3), type: "text/markdown" };
    const result = await telegram.sendFile("document", file, { caption: "x".repeat(2000), silent: true });
    expect(result).toEqual({ ok: true, messageIds: [1] });
    expect(server.calls[0]!.method).toBe("sendDocument");
    expect((server.calls[0]!.body.caption as string).length).toBe(1024);
    expect(server.calls[0]!.body.disable_notification).toBe("true");
  } finally {
    server.stop();
  }
});

test("a photo answered 400 is sent once more as a document", async () => {
  const server = startFakeTelegram();
  try {
    server.queue("sendPhoto", { status: 400, body: { ok: false, description: "PHOTO_INVALID_DIMENSIONS" } });
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl }) as Telegram;
    const result = await telegram.sendFile("photo", { name: "p.png", bytes: new Uint8Array(3), type: "image/png" });
    expect(result.ok).toBe(true);
    expect(server.calls.map((call) => call.method)).toEqual(["sendPhoto", "sendDocument"]);
    expect(server.calls[1]!.files[0]).toMatchObject({ field: "document", name: "p.png" });
  } finally {
    server.stop();
  }
});

test("sendFile as a voice note is a sendVoice with the voice field and the duration (s-tg-10)", async () => {
  const server = startFakeTelegram();
  try {
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl }) as Telegram;
    const file = { name: "reply.ogg", bytes: new Uint8Array(3), type: "audio/ogg" };
    const result = await telegram.sendFile("voice", file, { replyTo: 9, durationS: 4 });
    expect(result.ok).toBe(true);
    expect(server.calls[0]!.method).toBe("sendVoice");
    expect(server.calls[0]!.files[0]).toMatchObject({ field: "voice", name: "reply.ogg" });
    expect(server.calls[0]!.body.duration).toBe("4");
    expect(server.calls[0]!.body.reply_parameters).toMatchObject({ message_id: 9 });
    expect(server.calls[0]!.body.disable_notification).toBeUndefined();
  } finally {
    server.stop();
  }
});

test("onSent receives full text, source, messageIds and optional task only when send succeeds (k-tgreplyto-1)", async () => {
  // Purpose: verify told passes messageIds and task on ok sends, passes undefined task when omitted, and skips onSent on failed sends or missing source.
  const server = startFakeTelegram();
  const seen: { full: string; source: string; ids: number[]; task?: string }[] = [];
  try {
    const telegram = createTelegram({
      token: TOKEN,
      allowedChats: [CHAT],
      baseUrl: server.baseUrl,
      onSent: (full, source, ids, task) => void seen.push({ full, source, ids, ...(task === undefined ? {} : { task }) }),
    }) as Telegram;

    expect(await telegram.send("done", { source: "task", task: "t1" })).toEqual({ ok: true, messageIds: [1] });
    expect(await telegram.send(LONG_TEXT, { source: "escalate" })).toEqual({ ok: true, messageIds: [2, 3] });
    expect(await telegram.send("no source")).toEqual({ ok: true, messageIds: [4] });

    const broken = createTelegram({
      token: TOKEN,
      allowedChats: [CHAT],
      baseUrl: "http://127.0.0.1:1",
      onSent: (full, source, ids, task) => void seen.push({ full, source, ids, ...(task === undefined ? {} : { task }) }),
    }) as Telegram;
    expect((await broken.send("fail", { source: "task", task: "t2" })).ok).toBe(false);

    expect(seen).toEqual([
      { full: "done", source: "task", ids: [1], task: "t1" },
      { full: LONG_TEXT, source: "escalate", ids: [2, 3] },
    ]);
  } finally {
    server.stop();
  }
});

test("a send in a topic carries message_thread_id and onSent names the topic's thread; a send in main carries none and names telegram (k-tgtopic-1)", async () => {
  // Purpose: prove `SendSource.topic` adds `message_thread_id` to sendMessage and to an upload, and the same field gives onSent its conv.
  const server = startFakeTelegram();
  const seen: { full: string; conv: string }[] = [];
  try {
    const telegram = createTelegram({
      token: TOKEN,
      allowedChats: [CHAT],
      baseUrl: server.baseUrl,
      onSent: (full, _source, _ids, _task, conv) => void seen.push({ full, conv }),
    }) as Telegram;
    const topic = { conv: "thread:法语" as const, id: 10 };
    expect((await telegram.send("Bonjour", { source: "chat", topic })).ok).toBe(true);
    expect((await telegram.send("main", { source: "chat" })).ok).toBe(true);
    const file = { name: "reply.ogg", bytes: new Uint8Array(3), type: "audio/ogg" };
    expect((await telegram.sendFile("voice", file, { source: "voice_reply", topic })).ok).toBe(true);
    expect(server.calls[0]!.body.message_thread_id).toBe(10);
    expect(server.calls[1]!.body).not.toHaveProperty("message_thread_id");
    expect(server.calls[2]!.method).toBe("sendVoice");
    expect(String(server.calls[2]!.body.message_thread_id)).toBe("10");
    expect(seen).toEqual([
      { full: "Bonjour", conv: "thread:法语" },
      { full: "main", conv: "telegram" },
      { full: "[voice reply.ogg]", conv: "thread:法语" },
    ]);
  } finally {
    server.stop();
  }
});

test("a host card's own entities are sliced with the chunks and a 400 resends that chunk plain once (k-tg-cards-1)", async () => {
  // Purpose: `send(..., { entities })` carries the caller's spans across Telegram's chunk cut, and a refused span set never loses the text.
  const server = startFakeTelegram();
  try {
    const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
    const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl, onStage: (stage, fields) => void stages.push({ stage, fields }) })!;
    const entities: MessageEntity[] = [
      { type: "bold", offset: 0, length: 100 },
      { type: "code", offset: LONG_TEXT.length - 100, length: 100 },
    ];
    expect((await telegram.send(LONG_TEXT, { entities })).ok).toBe(true);
    expect(server.calls).toHaveLength(2);
    expect(server.calls[0]!.body.entities).toEqual([{ type: "bold", offset: 0, length: 100 }]);
    const second = server.calls[1]!.body;
    const text = String(second.text);
    expect(second.entities).toEqual([{ type: "code", offset: text.length - 100, length: 100 }]);
    expect(server.calls.map((call) => call.body.text).join("\n")).toBe(LONG_TEXT);
    expect(stages).toEqual([]);

    server.queue("sendMessage", { status: 400, body: { ok: false, description: "Bad Request: can't parse entities" } });
    expect((await telegram.send("Status\nline", { entities: [{ type: "bold", offset: 0, length: 6 }] })).ok).toBe(true);
    const [refused, plain] = server.calls.slice(2);
    expect(refused!.body.entities).toEqual([{ type: "bold", offset: 0, length: 6 }]);
    expect(plain!.body).toEqual({ chat_id: CHAT, text: "Status\nline" });
    expect(stages).toEqual([{ stage: "telegram_format_fallback", fields: { reason: "telegram_400" } }]);

    // An empty list is a plain send: no entities field at all.
    await telegram.send("plain", { entities: [] });
    expect(server.calls.at(-1)!.body).toEqual({ chat_id: CHAT, text: "plain" });
  } finally {
    server.stop();
  }
});
