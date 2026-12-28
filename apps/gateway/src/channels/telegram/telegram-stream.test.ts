// Tests the Telegram turn's live feedback (k-tg-stream-1): the 👀 reaction, and a reply segment's
// throttled preview finalized in place with its Markdown entities, over the fake Bot API server
// (`test/fixtures/fake-telegram.ts`) and a hand-driven clock; no model is called.

import { expect, test } from "bun:test";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { createImageRefs } from "../../agent/image-refs";
import { createTelegram, type Telegram } from "./telegram";
import { createTelegramApi } from "./telegram-api";
import { createTelegramChat } from "./telegram-chat";
import { ACK_REACTION_EMOJI, createStreamSegment, STREAM_CURSOR, startReactionAck } from "./telegram-stream";

const TOKEN = "1:stream-test";
const CHAT = 42;

/** Loopback HTTP round-trips are real: give them time to land between two looks. */
const drain = () => Bun.sleep(60);

/** A clock and timer list the test advances by hand, firing due timers in time order. */
const clock = () => {
  let t = 0;
  const timers: { at: number; callback: () => void }[] = [];
  return {
    now: () => t,
    setTimer(callback: () => void, ms: number): unknown {
      const timer = { at: t + ms, callback };
      timers.push(timer);
      return timer;
    },
    clearTimer(handle: unknown): void {
      const index = timers.indexOf(handle as { at: number; callback: () => void });
      if (index >= 0) timers.splice(index, 1);
    },
    async advance(ms: number): Promise<void> {
      const until = t + ms;
      for (;;) {
        const due = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) break;
        timers.splice(timers.indexOf(due), 1);
        t = due.at;
        due.callback();
        await drain();
      }
      t = until;
      await drain();
    },
  };
};

const rig = () => {
  const server = startFakeTelegram();
  const api = createTelegramApi({ token: TOKEN, baseUrl: server.baseUrl });
  const telegram = createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: server.baseUrl }) as Telegram;
  const time = clock();
  const stages: string[] = [];
  const onStage = (stage: string) => void stages.push(stage);
  const segment = createStreamSegment({ api, chatId: CHAT, telegram, replyTo: 77, now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer, onStage });
  const callsOf = (method: string) => server.calls.filter((call) => call.method === method);
  return { server, api, telegram, time, stages, onStage, segment, callsOf };
};

const LONG = "The weather today is mild and the market has fresh greens.";

test("the reaction is set at once, cleared once, and a failure is one stage", async () => {
  const { server, api, stages, onStage, callsOf } = rig();
  try {
    const clear = startReactionAck({ api, chatId: CHAT, messageId: 77, onStage });
    await drain();
    expect(callsOf("setMessageReaction").map((call) => call.body.reaction)).toEqual([[{ type: "emoji", emoji: ACK_REACTION_EMOJI }]]);
    clear();
    clear();
    await drain();
    expect(callsOf("setMessageReaction").map((call) => call.body.reaction)).toEqual([[{ type: "emoji", emoji: "👀" }], []]);
    server.queue("setMessageReaction", { status: 400, body: { ok: false, description: "Bad Request: REACTION_INVALID" } });
    startReactionAck({ api, chatId: CHAT, messageId: 78, onStage });
    startReactionAck({ api, chatId: CHAT, messageId: 0, onStage })();
    await drain();
    expect(stages).toEqual(["telegram_reaction_failed"]);
    expect(callsOf("setMessageReaction")).toHaveLength(3);
  } finally {
    server.stop();
  }
});

test("a short reply that ends before the first frame is one formatted send and no edit", async () => {
  const { server, segment, time, callsOf } = rig();
  try {
    segment.push("Hi **there**");
    await time.advance(100);
    const ids = await segment.finish("Hi **there**");
    expect(callsOf("editMessageText")).toHaveLength(0);
    const sends = callsOf("sendMessage");
    expect(sends.map((call) => call.body.text)).toEqual(["Hi there"]);
    expect(sends[0]!.body.entities).toEqual([{ type: "bold", offset: 3, length: 5 }]);
    expect(ids).toEqual([1]);
  } finally {
    server.stop();
  }
});

test("a streaming reply previews with a cursor, edits at most once per interval, and finalizes in place", async () => {
  const { server, segment, time, callsOf } = rig();
  try {
    segment.push(LONG);
    await drain();
    const sends = callsOf("sendMessage");
    expect(sends.map((call) => call.body.text)).toEqual([LONG + STREAM_CURSOR]);
    expect(sends[0]!.body.reply_parameters).toEqual({ message_id: 77, allow_sending_without_reply: true });
    await time.advance(100);
    segment.push(" Also");
    await time.advance(500);
    segment.push(" **eggs**.");
    await time.advance(500);
    expect(callsOf("editMessageText")).toHaveLength(0);
    await time.advance(200);
    expect(callsOf("editMessageText").map((call) => call.body.text)).toEqual([`${LONG} Also **eggs**.${STREAM_CURSOR}`]);
    const ids = await segment.finish(`${LONG} Also **eggs**.`);
    const edits = callsOf("editMessageText");
    expect(edits).toHaveLength(2);
    expect(edits[1]!.body.text).toBe(`${LONG} Also eggs.`);
    expect(edits[1]!.body.entities).toEqual([{ type: "bold", offset: LONG.length + 6, length: 4 }]);
    expect(edits[1]!.body.message_id).toBe(1);
    expect(callsOf("sendMessage")).toHaveLength(1);
    expect(ids).toEqual([1]);
  } finally {
    server.stop();
  }
});

test("a 429 on a preview edit stops the previews; the final edit still runs", async () => {
  const { server, segment, time, stages, callsOf } = rig();
  try {
    segment.push(LONG);
    await drain();
    server.queue("editMessageText", { status: 429, body: { ok: false, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } } });
    segment.push(" one");
    await time.advance(1300);
    expect(callsOf("editMessageText")).toHaveLength(1);
    expect(stages).toContain("telegram_stream_rate_limited");
    segment.push(" two");
    await time.advance(5000);
    expect(callsOf("editMessageText")).toHaveLength(1);
    const ids = await segment.finish(`${LONG} one two`);
    const edits = callsOf("editMessageText");
    expect(edits).toHaveLength(2);
    expect(edits[1]!.body.text).toBe(`${LONG} one two`);
    expect(ids).toEqual([1]);
  } finally {
    server.stop();
  }
});

test("a segment past the rollover length is finalized and continues in a second message", async () => {
  const { server, segment, callsOf } = rig();
  try {
    const line = `${"word ".repeat(15).trim()}\n`;
    const full = line.repeat(60);
    segment.push(line);
    await drain();
    for (let index = 1; index < 60; index += 1) segment.push(line);
    const ids = await segment.finish(full.trim());
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    const first = callsOf("editMessageText").at(-1)!.body.text as string;
    const second = callsOf("sendMessage").at(-1)!.body.text as string;
    expect(first.length).toBeLessThan(3800);
    expect(first.endsWith(STREAM_CURSOR)).toBe(false);
    expect(`${first}\n${second}`).toBe(full.trim());
  } finally {
    server.stop();
  }
});

test("a stopped segment sends and edits nothing more", async () => {
  const { server, segment, time, callsOf } = rig();
  try {
    segment.push(LONG);
    await drain();
    segment.push(" more");
    segment.stop();
    await time.advance(5000);
    expect(await segment.finish(`${LONG} more`)).toEqual([]);
    await drain();
    expect(callsOf("editMessageText")).toHaveLength(0);
    expect(callsOf("sendMessage")).toHaveLength(1);
  } finally {
    server.stop();
  }
});

test("a chat turn sets the reaction, streams and finalizes each segment, then clears the reaction", async () => {
  const { server, api, telegram, time, callsOf } = rig();
  const SEGMENT_END = Symbol("segment end");
  const END = Symbol("end");
  const feed: (string | symbol)[] = [];
  let wake = () => {};
  const recorded: number[][] = [];
  const chat = createTelegramChat({
    api,
    chatId: CHAT,
    telegram,
    turn: (_conv, _text, options) => ({
      async *[Symbol.asyncIterator]() {
        options.onSeq?.(5);
        for (;;) {
          while (feed.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
          const item = feed.shift()!;
          if (item === END) return;
          if (item === SEGMENT_END) options.onSegmentEnd();
          else yield item as string;
        }
      },
    }),
    recordSent: async (ids) => void recorded.push(ids),
    route: async (topic) => `thread:topic-${topic.id}`,
    voice: { transcribe: async () => undefined },
    image: { fetchImage: async () => undefined },
    imageRefs: createImageRefs({ id: () => "r1" }),
    abort: async () => {},
    language: () => "en",
    onOwnerInput: () => {},
    now: time.now,
    command: async () => {},
    setTimer: time.setTimer,
    clearTimer: time.clearTimer,
    streamPreview: true,
    ackReaction: true,
  });
  const give = async (item: string | symbol) => {
    feed.push(item);
    wake();
    await drain();
  };
  try {
    chat.onMessage({ chatId: CHAT, messageId: 77, text: "what's up?" });
    await drain();
    await give(LONG);
    await give(" **Checking.**");
    await time.advance(1300);
    await give(SEGMENT_END);
    await give("Done.");
    await give(END);
    await chat.idle();
    await drain();
    expect(callsOf("setMessageReaction").map((call) => call.body.reaction)).toEqual([[{ type: "emoji", emoji: "👀" }], []]);
    expect(callsOf("sendMessage").map((call) => call.body.text)).toEqual([LONG + STREAM_CURSOR, "Done."]);
    const edits = callsOf("editMessageText");
    expect(edits.map((call) => call.body.text)).toEqual([`${LONG} **Checking.**${STREAM_CURSOR}`, `${LONG} Checking.`]);
    expect(edits[1]!.body.entities).toEqual([{ type: "bold", offset: LONG.length + 1, length: 9 }]);
    expect(recorded).toHaveLength(2);
    const setAt = server.calls.findIndex((call) => call.method === "setMessageReaction");
    const clearedAt = server.calls.findLastIndex((call) => call.method === "setMessageReaction");
    const lastSend = server.calls.findLastIndex((call) => call.method === "sendMessage");
    expect(setAt).toBeLessThan(server.calls.findIndex((call) => call.method === "sendMessage"));
    expect(clearedAt).toBeGreaterThan(lastSend);
  } finally {
    server.stop();
  }
});
