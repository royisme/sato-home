// The chat's fakes (`src/channels/telegram/telegram-chat.ts`, s-tg-4, s-tg-5 and s-tg-6): the Bot API, the
// send client, the timer, the scripted turn and the rig that puts them together. The voice note
// (s-tg-6) runs through the real voice module over a fake decoder and batch transcription, and a command
// (s-tg-5) answers through the real `createTelegramCommands` over the same send client.
//
// Caller: `src/channels/telegram/telegram-chat.test.ts`.

import type { HistoryTask } from "../../src/agent/history";
import { createImageRefs } from "../../src/agent/image-refs";
import type { Transcript } from "../../src/voice/stt";
import type { SendTopic, Telegram } from "../../src/channels/telegram/telegram";
import type { TgTopic } from "../../src/channels/telegram/telegram-topics";
import type { Conv, ThreadConv } from "../../src/coordinator/journal";
import type { ApiResult } from "../../src/channels/telegram/telegram-api";
import { createTelegramChat } from "../../src/channels/telegram/telegram-chat";
import { createTelegramCommands } from "../../src/channels/telegram/telegram-commands";
import { createTelegramImage } from "../../src/channels/telegram/telegram-image";
import type { TgMessage } from "../../src/channels/telegram/telegram-poll";
import { createTelegramVoice } from "../../src/channels/telegram/telegram-voice";

export const CHAT = 42;

/** The clock the chat records an owner input with (s-quiet-1). */
export const OWNER_INPUT_AT = Date.parse("2026-11-05T14:00:00Z");

/** Let queued promises (the answer chain, the typing sends) run between two looks. */
export const settle = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** The Bot API as the chat uses it: every call recorded; `typingFailures` answers a sendChatAction with a 500. */
export const fakeApi = () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let typingFailures = 0;
  return {
    calls,
    failTyping(times: number) {
      typingFailures = times;
    },
    api: {
      async call<T>(method: string, params: object): Promise<ApiResult<T>> {
        calls.push({ method, params: params as Record<string, unknown> });
        if (method === "sendChatAction" && typingFailures > 0) {
          typingFailures -= 1;
          return { ok: false, status: 500, reason: "HTTP 500: Internal Server Error" };
        }
        return { ok: true, result: {} as T };
      },
    },
  };
};

/** The send client: every send recorded with its text and options. */
export const fakeTelegram = () => {
  const sends: { text: string; options?: { replyMarkup?: object; replyTo?: number; source?: string; topic?: SendTopic } }[] = [];
  const telegram: Telegram = {
    send: async (text, options) => {
      sends.push(options === undefined ? { text } : { text, options });
      return { ok: true, messageIds: [1] };
    },
    sendFile: async () => ({ ok: true, messageIds: [1] }),
  };
  return { sends, telegram };
};

/** A timer list the test advances, in time order, draining promises between fires. */
export const fakeTimers = () => {
  let now = 0;
  let seq = 0;
  const timers: { at: number; seq: number; callback: () => void }[] = [];
  return {
    async advance(ms: number): Promise<void> {
      // Timers are armed by a promise that has not run yet: let it schedule at this instant.
      await settle();
      const until = now + ms;
      for (;;) {
        const due = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
        if (due === undefined) break;
        timers.splice(timers.indexOf(due), 1);
        now = Math.max(now, due.at);
        due.callback();
        await settle();
      }
      now = until;
      await settle();
    },
    setTimer(callback: () => void, ms: number): unknown {
      const timer = { at: now + ms, seq: seq++, callback };
      timers.push(timer);
      return timer;
    },
    clearTimer(handle: unknown): void {
      const index = timers.indexOf(handle as { at: number; seq: number; callback: () => void });
      if (index >= 0) timers.splice(index, 1);
    },
  };
};

/** A turn the test resolves by hand; `started` is every text the turn was called with. */
export const scriptedTurn = () => {
  /** The owner's text of every turn, after the `[message_id N]` line the chat writes first (k-chan-1). */
  const started: string[] = [];
  /** Every turn's whole input, that line included. */
  const inputs: string[] = [];
  /** Every turn's channel tag, in the order the turns were called. */
  const tags: (string | undefined)[] = [];
  let next: { text: string; resolve: (delta: string) => void; reject: (error: Error) => void } | undefined;
  /** Intake's queue for a text conversation (k-coord-1): each turn starts after the one before it ended. */
  let tail: Promise<void> = Promise.resolve();
  const turn = (text: string, options: { onSegmentEnd: () => void; tag?: string; seq?: number }): AsyncIterable<string> => ({
    async *[Symbol.asyncIterator]() {
      tags.push(options.tag);
      const previous = tail;
      let release = () => {};
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await previous;
        inputs.push(text);
        started.push(text.replace(/^\[message_id \d+\]\n/, ""));
        yield await new Promise<string>((resolve, reject) => {
          next = { text, resolve, reject };
        });
      } finally {
        release();
      }
    },
  });
  /** The queue may still be draining to this turn: resolve only once its promise is armed. */
  const untilArmed = async (): Promise<void> => {
    for (let attempt = 0; attempt < 100 && next === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  return {
    started,
    inputs,
    tags,
    turn,
    async resolve(delta: string): Promise<void> {
      await untilArmed();
      next?.resolve(delta);
      next = undefined;
      await settle();
    },
    async reject(error: Error): Promise<void> {
      await untilArmed();
      next?.reject(error);
      next = undefined;
      await settle();
    },
  };
};

/** The batch transcription of a whole note (s-tg-6, d-tgvoice-2): the transcript it answers with. */
export const fakeTranscribe = (transcript: Transcript = { text: "可以" }) =>
  async (): Promise<Transcript> => transcript;

/** The Bot API as the voice module uses it: the file's path and the bytes. */
export const fakeVoiceApi = () => {
  const api = {
    async call<T>(method: string): Promise<ApiResult<T>> {
      if (method === "getFile") {
        const answer = {
          ok: true,
          result: { file_id: "f1", file_unique_id: "f1", file_size: 3, file_path: "voice/f1.oga" },
        };
        return answer as unknown as ApiResult<T>;
      }
      return { ok: true, result: {} as T };
    },
    async download(): Promise<ApiResult<Uint8Array>> {
      return { ok: true, result: new Uint8Array([1, 2, 3]) };
    },
  };
  return api;
};

/** The Bot API as the image module uses it (s-tg-16): the file's path and the bytes. */
export const fakeImageApi = () => {
  const api = {
    async call<T>(method: string): Promise<ApiResult<T>> {
      if (method === "getFile") {
        const answer = {
          ok: true,
          result: { file_id: "f1", file_unique_id: "f1", file_size: 3, file_path: "photos/f1.jpg" },
        };
        return answer as unknown as ApiResult<T>;
      }
      return { ok: true, result: {} as T };
    },
    async download(): Promise<ApiResult<Uint8Array>> {
      return { ok: true, result: new Uint8Array([1, 2, 3]) };
    },
  };
  return api;
};

/** One chat over the fakes: the timer drives the typing refresh, the stages are recorded, the voice
 * module answers a note over a fake decoder and STT session, the image module answers a picture
 * over a fake Bot API (s-tg-16), and a command answers through the real `createTelegramCommands`
 * over the same send client. */
export const chatOver = (
  options: {
    tasks?: HistoryTask[];
    voiceReplyGate?: Promise<void>;
    /** The thread of a topic (k-tgtopic-1); absent, topic N is `thread:topic-N`. */
    route?: (topic: TgTopic) => Promise<ThreadConv>;
    /** The owner's file: the line the turn reads for it. */
    document?: { save(message: TgMessage): Promise<string | undefined> };
  } = {},
) => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const timers = fakeTimers();
  const script = scriptedTurn();
  let refId = 0;
  const imageRefs = createImageRefs({ id: () => `r${++refId}` });
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  /** The conversation of every `/stop` abort (k-tgtopic-1). */
  const aborts: Conv[] = [];
  /** The conversation of every turn, in the order the turns were called (k-tgtopic-1). */
  const convs: Conv[] = [];
  /** Every voice-note reply asked for (s-tg-10): the text, the owner's message id and its topic. */
  const voiceReplies: { reply: string; replyTo: number; topic?: SendTopic }[] = [];
  /** The moments the owner wrote or spoke, kept for the night rule (s-quiet-1). */
  const ownerInputs: number[] = [];
  // The real voice module (s-tg-6) over a fake decoder and batch transcription.
  const voice = createTelegramVoice({
    api: fakeVoiceApi(),
    telegram: telegram.telegram,
    decode: async () => new Int16Array(16000),
    transcribe: fakeTranscribe(),
    language: () => "en",
  });
  // The real image module (s-tg-16) over a fake Bot API: the picture's bytes and its type.
  const image = createTelegramImage({
    api: fakeImageApi(),
    telegram: telegram.telegram,
    language: () => "en",
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  // The commands' /stop goes back to the chat, so the seam is filled in once the chat exists.
  let stopReply: (conv: Conv) => Promise<boolean> = async () => false;
  const commands = createTelegramCommands({ nameOf: () => undefined,
    telegram: telegram.telegram,
    controller: { requests: async () => [] },
    history: async () => ({ day: "2026-11-05", timeZone: "America/Toronto", approvals: [], tasks: options.tasks ?? [] }),
    pageVisible: () => true,
    quietUntil: () => undefined,
    stopReply: (conv) => stopReply(conv),
    now: () => Date.parse("2026-11-05T14:00:00Z"),
    timeZone: "America/Toronto",
    language: () => "en",
  });
  const chat = createTelegramChat({
    api: api.api,
    chatId: CHAT,
    telegram: telegram.telegram,
    turn: (conv, text, turnOptions) => {
      convs.push(conv);
      return script.turn(text, turnOptions);
    },
    route: options.route ?? (async (topic) => `thread:topic-${topic.id}`),
    voice,
    image,
    imageRefs,
    ...(options.document === undefined ? {} : { document: options.document }),
    voiceReply: {
      send: async (reply, replyTo, topic) => {
        voiceReplies.push(topic === undefined ? { reply, replyTo } : { reply, replyTo, topic });
        await options.voiceReplyGate;
      },
      // The mode that calls it is tested in `channels/telegram/telegram-chat-voice-reply.test.ts`.
      speak: async () => ({ ok: true, messageId: 1 }),
    },
    abort: async (conv) => {
      aborts.push(conv);
    },
    language: () => "en",
    // The owner wrote: the moment is kept for the night rule (s-quiet-1).
    onOwnerInput: (atMs) => {
      ownerInputs.push(atMs);
    },
    now: () => OWNER_INPUT_AT,
    command: (name, messageId, arg, at) => commands.run(name, messageId, arg, at),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  stopReply = (conv) => chat.stopReply(conv);
  return { api, telegram, timers, script, stages, aborts, convs, voiceReplies, ownerInputs, chat, imageRefs };
};

/** One owner message, as the poll hands it over. */
export const message = (over: Partial<TgMessage> = {}): TgMessage => ({
  chatId: CHAT,
  messageId: 77,
  text: "任务怎么样了？",
  ...over,
});

/** One voice note from the owner's chat (s-tg-6). */
export const voiceMessage = (over: Partial<TgMessage> = {}): TgMessage => ({
  chatId: CHAT,
  messageId: 77,
  text: undefined,
  voice: { fileId: "f1", durationS: 3, sizeBytes: 100 },
  ...over,
});

/** One picture from the owner's chat (s-tg-16), with its caption. */
export const imageMessage = (over: Partial<TgMessage> = {}): TgMessage => ({
  chatId: CHAT,
  messageId: 77,
  text: undefined,
  image: { fileId: "f1", sizeBytes: 3, mime: "image/jpeg" },
  ...over,
});

/** The typing indicator calls the chat made. */
export const typingCalls = (api: ReturnType<typeof fakeApi>) =>
  api.calls.filter((call) => call.method === "sendChatAction");
