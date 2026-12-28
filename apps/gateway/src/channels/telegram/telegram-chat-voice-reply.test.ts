// How a voice note is answered (`channels/telegram/telegram-chat.ts`, k-tgreply-2): the owner's
// `voiceNoteReply` setting chooses text and voice (today), voice only, or text only; voice only keeps the
// segments back, speaks them once and sends the text whenever the note alone would lose words. Over a fake
// turn that ends segments, a fake send client and a fake `voiceReply` whose `speak` returns a scripted
// result: no model, no network. Caller: `bun test`.

import { expect, test } from "bun:test";
import type { VoiceNoteReply } from "../../config/schema";
import { createTelegramChat } from "./telegram-chat";
import { TELEGRAM_VOICE_ONLY_TAG, TELEGRAM_VOICE_TAG, TELEGRAM_VOICE_TEXT_TAG } from "./telegram-tags";
import type { VoiceReplyResult } from "./telegram-voice-reply";
import type { SendTopic } from "./telegram";
import type { Conv } from "../../coordinator/journal";
import { CHAT, fakeApi, fakeTelegram, fakeTimers, message, settle, typingCalls, voiceMessage } from "../../../test/fixtures/telegram-chat";

type Rig = {
  modes: VoiceNoteReply[];
  speak?: VoiceReplyResult;
  /** The first segment's words (default "第一段"). */
  firstSegment?: string;
  /** The turn waits on this before it ends, so a test can stop it first. */
  gate?: Promise<void>;
  /** No `voiceNoteReply` dep at all. */
  withoutMode?: boolean;
  /** The first text send stays open (after Telegram took it) until this resolves. */
  holdFirstSend?: Promise<void>;
};

/** A chat whose turn says "第一段" and "第二段" as two segments; `modes` is read once per turn, in order. */
const rig = (options: Rig) => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const timers = fakeTimers();
  const events: string[] = [];
  const speaks: { text: string; replyTo?: number; topic?: SendTopic }[] = [];
  const voiceReplies: { reply: string; replyTo: number; topic?: SendTopic }[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const modes = [...options.modes];
  /** The tags the turn fake was given, one per turn (d-tgvoicetag-1). */
  const tags: (string | undefined)[] = [];
  /** Whether each turn was marked spoken, one per turn (k-speechfacts-1). */
  const spokens: (true | undefined)[] = [];
  let aborted = false;
  const sends = telegram.sends;
  const send = telegram.telegram.send;
  let held = false;
  telegram.telegram.send = async (text, sendOptions) => {
    events.push(`text:${text}`);
    const result = await send(text, sendOptions);
    if (options.holdFirstSend !== undefined && !held) {
      held = true;
      await options.holdFirstSend;
    }
    return result;
  };
  const turn = (_conv: Conv, _text: string, turnOptions: { onSegmentEnd: () => void; tag?: string; spoken?: true }): AsyncIterable<string> => ({
    async *[Symbol.asyncIterator]() {
      tags.push(turnOptions.tag);
      spokens.push(turnOptions.spoken);
      yield options.firstSegment ?? "第一段";
      turnOptions.onSegmentEnd();
      yield "第二段";
      await options.gate;
    },
  });
  const chat = createTelegramChat({
    api: api.api,
    chatId: CHAT,
    telegram: telegram.telegram,
    turn,
    route: async (topic) => `thread:topic-${topic.id}`,
    voice: { transcribe: async () => "你好" },
    image: { fetchImage: async () => undefined },
    imageRefs: undefined as never,
    voiceReply: {
      send: async (reply, replyTo, topic) => {
        events.push("send");
        voiceReplies.push(topic === undefined ? { reply, replyTo } : { reply, replyTo, topic });
      },
      speak: async (text, replyTo, topic) => {
        events.push("speak");
        speaks.push({ text, ...(replyTo === undefined ? {} : { replyTo }), ...(topic === undefined ? {} : { topic }) });
        return options.speak ?? { ok: true, messageId: 9 };
      },
    },
    ...(options.withoutMode ? {} : { voiceNoteReply: () => modes.shift() ?? "text_and_voice" }),
    abort: async () => {
      aborted = true;
    },
    language: () => "en",
    onOwnerInput: () => {},
    now: () => 1000,
    command: async () => {},
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  return { api, sends, events, speaks, voiceReplies, stages, tags, spokens, chat, aborted: () => aborted };
};

const voiceStage = (stages: { stage: string; fields?: Record<string, unknown> }[]) =>
  stages.filter((entry) => entry.stage === "telegram_voice_reply");

test("text mode: a voice-note turn of two segments sends two texts and no voice note", async () => {
  const h = rig({ modes: ["text"] });
  h.chat.onMessage(voiceMessage());
  await h.chat.idle();
  expect(h.sends.map((send) => send.text)).toEqual(["第一段", "第二段"]);
  expect(h.speaks).toEqual([]);
  expect(h.voiceReplies).toEqual([]);
  expect(voiceStage(h.stages)).toEqual([]);
});

test("no voiceNoteReply dep: exactly today's path, two texts and then the voice note of the joined reply", async () => {
  const h = rig({ modes: [], withoutMode: true });
  h.chat.onMessage(voiceMessage());
  await h.chat.idle();
  expect(h.sends.map((send) => send.text)).toEqual(["第一段", "第二段"]);
  expect(h.voiceReplies).toEqual([{ reply: "第一段\n第二段", replyTo: 77 }]);
  expect(h.speaks).toEqual([]);
});

test("voice mode, speak ok: no text, one speak of the joined reply, record_voice throughout, one stage line", async () => {
  const h = rig({ modes: ["voice"] });
  h.chat.onMessage(voiceMessage());
  await h.chat.idle();
  expect(h.sends).toEqual([]);
  expect(h.speaks).toEqual([{ text: "第一段\n第二段", replyTo: 77 }]);
  expect(h.voiceReplies).toEqual([]);
  const actions = typingCalls(h.api).map((call) => call.params.action);
  expect(actions.length).toBeGreaterThan(0);
  expect(actions.every((action) => action === "record_voice")).toBe(true);
  expect(voiceStage(h.stages)).toEqual([
    { stage: "telegram_voice_reply", fields: { mode: "voice", ok: true, ms: 0, chars: 7, text_sent: false } },
  ]);
});

test("voice mode, speak fails (over 600, a TTS error): both segments go as text in order after speak, with the reason", async () => {
  for (const reason of ["the text is over 600 characters", "tts broke"]) {
    const h = rig({ modes: ["voice"], speak: { ok: false, reason } });
    h.chat.onMessage(voiceMessage());
    await h.chat.idle();
    expect(h.events).toEqual(["speak", "text:第一段", "text:第二段"]);
    expect(h.sends.map((send) => send.options?.replyTo)).toEqual([77, 77]);
    expect(voiceStage(h.stages)).toEqual([
      { stage: "telegram_voice_reply", fields: { mode: "voice", ok: false, ms: 0, chars: 7, text_sent: true, reason } },
    ]);
  }
});

test("voice mode, a reply with a bare URL: the voice note, then the text too", async () => {
  const h = rig({ modes: ["voice"], firstSegment: "看 https://example.com" });
  h.chat.onMessage(voiceMessage());
  await h.chat.idle();
  expect(h.events).toEqual(["speak", "text:看 https://example.com", "text:第二段"]);
  expect(voiceStage(h.stages)[0]!.fields).toMatchObject({ ok: true, text_sent: true });
});

test("voice mode, a turn stopped before it ends: no send and no speak", async () => {
  let release!: () => void;
  const h = rig({ modes: ["voice"], gate: new Promise<void>((resolve) => (release = resolve)) });
  h.chat.onMessage(voiceMessage());
  await settle();
  expect(await h.chat.stopReply("telegram")).toBe(true);
  release();
  await h.chat.idle();
  expect(h.aborted()).toBe(true);
  expect(h.sends).toEqual([]);
  expect(h.speaks).toEqual([]);
  expect(voiceStage(h.stages)).toEqual([]);
});

test("voice mode, a /stop while the first fallback text is being sent: the second segment is never sent and no stage line is written", async () => {
  const cases: { speak: VoiceReplyResult; firstSegment?: string }[] = [
    { speak: { ok: false, reason: "tts broke" } },
    { speak: { ok: true, messageId: 9 }, firstSegment: "看 https://example.com" },
  ];
  for (const { speak, firstSegment } of cases) {
    let release!: () => void;
    const h = rig({
      modes: ["voice"],
      speak,
      ...(firstSegment === undefined ? {} : { firstSegment }),
      holdFirstSend: new Promise<void>((resolve) => (release = resolve)),
    });
    h.chat.onMessage(voiceMessage());
    await settle();
    expect(h.sends).toHaveLength(1);
    expect(await h.chat.stopReply("telegram")).toBe(true);
    release();
    await h.chat.idle();
    expect(h.sends).toHaveLength(1);
    expect(h.events).not.toContain("text:第二段");
    expect(voiceStage(h.stages)).toEqual([]);
  }
});

test("voice mode, a typed turn: the texts go as today, no speak, the indicator is typing", async () => {
  const h = rig({ modes: ["voice"] });
  h.chat.onMessage(message());
  await h.chat.idle();
  expect(h.sends.map((send) => send.text)).toEqual(["第一段", "第二段"]);
  expect(h.speaks).toEqual([]);
  expect(h.voiceReplies).toEqual([]);
  expect(typingCalls(h.api).every((call) => call.params.action === "typing")).toBe(true);
});

test("a voice note's turn is given its mode's tag, in all three modes (d-tgvoicetag-1)", async () => {
  const tagsByMode: Record<VoiceNoteReply, string> = {
    text_and_voice: TELEGRAM_VOICE_TAG,
    voice: TELEGRAM_VOICE_ONLY_TAG,
    text: TELEGRAM_VOICE_TEXT_TAG,
  };
  for (const mode of ["text_and_voice", "voice", "text"] as const) {
    const h = rig({ modes: [mode] });
    h.chat.onMessage(voiceMessage());
    await h.chat.idle();
    expect(h.tags).toEqual([tagsByMode[mode]]);
  }
});

test("a voice note in voice mode gives the turn spoken: true; the other modes and a typed message do not (k-speechfacts-1)", async () => {
  // Purpose: proves only a voice note answered in voice mode marks its turn spoken, so only that turn gets the speech line.
  for (const mode of ["text_and_voice", "voice", "text"] as const) {
    const h = rig({ modes: [mode] });
    h.chat.onMessage(voiceMessage());
    await h.chat.idle();
    expect(h.spokens).toEqual([mode === "voice" ? true : undefined]);
  }
  const typed = rig({ modes: ["voice"] });
  typed.chat.onMessage(message());
  await typed.chat.idle();
  expect(typed.spokens).toEqual([undefined]);
});

test("the mode is read per turn: voice then text gives a voice-only reply, then a text reply", async () => {
  const h = rig({ modes: ["voice", "text"] });
  h.chat.onMessage(voiceMessage({ messageId: 77 }));
  await h.chat.idle();
  expect(h.sends).toEqual([]);
  expect(h.speaks).toHaveLength(1);
  h.chat.onMessage(voiceMessage({ messageId: 78 }));
  await h.chat.idle();
  expect(h.sends.map((send) => send.text)).toEqual(["第一段", "第二段"]);
  expect(h.speaks).toHaveLength(1);
});
