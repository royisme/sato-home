// The voice-note reply (`channels/telegram/telegram-voice-reply.ts`, s-tg-10) over a fake TTS and a fake
// encode, with the real send client against the fake Bot API: one record_voice, one sendVoice
// threaded on the owner's note with the duration from the PCM size, no TTS at all past the
// length limit, and a failed encode that sends nothing. Caller: `bun test`.

import { expect, test } from "bun:test";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { createTelegram, type Telegram } from "./telegram";
import { createTelegramApi } from "./telegram-api";
import { createVoiceReply, VOICE_REPLY_MAX_CHARS } from "./telegram-voice-reply";

const TOKEN = "123:SECRET-TOKEN-xyz";
const CHAT = 42;

const rig = (over: { encode?: (pcm: Uint8Array) => Promise<Uint8Array> } = {}) => {
  const server = startFakeTelegram();
  const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl }) as Telegram;
  const api = createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl });
  const ttsCalls: string[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const reply = createVoiceReply({
    telegram,
    api,
    chatId: CHAT,
    tts: (text) => {
      ttsCalls.push(text);
      return (async function* () {
        yield new Uint8Array(40_000);
        yield new Uint8Array(40_000);
      })();
    },
    encode: over.encode ?? (async (pcm) => new Uint8Array(pcm.length / 10)),
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  return { server, reply, ttsCalls, stages };
};

test("a reply is sent as one voice note: one record_voice, one sendVoice with duration and thread", async () => {
  const h = rig();
  try {
    await h.reply.send("好的，在做了。", 77);
    expect(h.server.calls.map((call) => call.method)).toEqual(["sendChatAction", "sendVoice"]);
    expect(h.server.calls[0]!.body).toMatchObject({ chat_id: CHAT, action: "record_voice" });
    const voice = h.server.calls[1]!;
    expect(voice.files[0]).toMatchObject({ field: "voice", name: "reply.ogg", size: 8000 });
    // 80000 bytes of PCM16 mono 16 kHz is 2.5 s, rounded.
    expect(voice.body.duration).toBe(String(Math.round(80_000 / 32_000)));
    expect(voice.body.reply_parameters).toMatchObject({ message_id: 77 });
    expect(voice.body.disable_notification).toBeUndefined();
    expect(h.stages).toEqual([]);
  } finally {
    h.server.stop();
  }
});

test("a reply with markdown reaches the tts cleaned and the length check stays on the raw reply", async () => {
  const h = rig();
  try {
    await h.reply.send("**好的**，见 [菜单](https://x.com/s?q=1) 和 https://y.com 。", 77);
    expect(h.ttsCalls).toEqual(["好的，见 菜单 和 。"]);
    // 500 speakable letters plus a long URL: over the limit as written, so no voice.
    await h.reply.send(`${"x".repeat(500)} https://example.com/${"p".repeat(100)}`, 78);
    expect(h.ttsCalls).toHaveLength(1);
  } finally {
    h.server.stop();
  }
});

test("a reply with nothing speakable sends no voice", async () => {
  const h = rig();
  try {
    await h.reply.send("https://example.com", 77);
    expect(h.ttsCalls).toEqual([]);
    expect(h.server.calls).toEqual([]);
  } finally {
    h.server.stop();
  }
});

test("a reply over the length limit gets no tts call and no send", async () => {
  const h = rig();
  try {
    await h.reply.send("x".repeat(VOICE_REPLY_MAX_CHARS + 1), 77);
    expect(h.ttsCalls).toEqual([]);
    expect(h.server.calls).toEqual([]);
    expect(h.stages).toEqual([{ stage: "telegram_voice_reply_skipped", fields: { reason: "too_long" } }]);
  } finally {
    h.server.stop();
  }
});

test("a throwing encode sends no voice note and records one stage", async () => {
  const h = rig({
    encode: async () => {
      throw new Error("ffmpeg exited 1");
    },
  });
  try {
    await h.reply.send("hello", 77);
    expect(h.server.calls.map((call) => call.method)).toEqual(["sendChatAction"]);
    expect(h.stages).toEqual([{ stage: "telegram_voice_reply_failed", fields: { message: "ffmpeg exited 1" } }]);
  } finally {
    h.server.stop();
  }
});

test("speak returns ok with messageId on success and failure reasons without throwing", async () => {
  const h = rig();
  try {
    const success = await h.reply.speak("好的", 77);
    expect(success).toMatchObject({ ok: true });
    expect(typeof (success as { ok: true; messageId: number }).messageId).toBe("number");

    const over = await h.reply.speak("x".repeat(VOICE_REPLY_MAX_CHARS + 1));
    expect(over).toEqual({ ok: false, reason: `the text is over ${VOICE_REPLY_MAX_CHARS} characters` });

    const notSpeakable = await h.reply.speak("https://example.com");
    expect(notSpeakable).toEqual({ ok: false, reason: "nothing in the text can be spoken" });
  } finally {
    h.server.stop();
  }
});

test("a voice reply in a topic carries message_thread_id on the record_voice action and the sendVoice; in main neither does (k-tgtopic-1)", async () => {
  // Purpose: prove `send` and `speak` put the topic on both Bot API calls of a topic's voice reply, and none in main.
  const h = rig();
  try {
    const topic = { conv: "thread:法语" as const, id: 10 };
    await h.reply.send("Bonjour", 77, topic);
    expect((await h.reply.speak("Salut", undefined, topic)).ok).toBe(true);
    await h.reply.send("main", 78);
    expect(h.server.calls.map((call) => [call.method, call.body.message_thread_id === undefined ? undefined : String(call.body.message_thread_id)])).toEqual([
      ["sendChatAction", "10"], ["sendVoice", "10"],
      ["sendChatAction", "10"], ["sendVoice", "10"],
      ["sendChatAction", undefined], ["sendVoice", undefined],
    ]);
  } finally {
    h.server.stop();
  }
});
