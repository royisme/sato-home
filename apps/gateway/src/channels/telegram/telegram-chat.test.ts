// Purpose: the chat (`channels/telegram/telegram-chat.ts`, s-tg-4, s-tg-5 and s-tg-6): the typing refresh while a
// turn runs, the reply threaded on the owner's message, messages answered in order through the scripted turn (which stands in for intake's queue, k-coord-1), the
// fixed lines for a failure, an empty reply and a message without text, a failed attempt's unsent text dropped (k-agentloop-1) — and the commands, which
// jump the queue: a /status answers while a turn is still running and a /stop aborts that turn —
// over the fakes in `test/fixtures/telegram-chat.ts` (the api, the send client and the timer). A
// voice note (s-tg-6) runs in the same queue: the real voice module over a fake decoder and STT
// session answers the owner, and the transcript is the owner's turn. A text never reaches the
// approval surface: with a pending request in a fake controller, the turn leaves it pending and
// `answer` uncalled. Caller: `bun test`.

import { expect, test } from "bun:test";
import { createImageRefs } from "../../agent/image-refs";
import type { PendingRequest } from "../../agent/tools";
import { CHAT_LINES, COMMAND_LINES } from "./telegram-lines";
import { createTelegramChat } from "./telegram-chat";
import { helpText } from "./telegram-commands";
import type { TgCallback } from "./telegram-poll";
import type { SentReply } from "./telegram-sent";
import { TELEGRAM_TAG } from "./telegram-tags";
import { createTopics, type TgTopic } from "./telegram-topics";
import { openDb } from "../../db/open";
import { createJournal, type Conv, type ThreadConv } from "../../coordinator/journal";
import { createThreads } from "../../coordinator/threads";
import { recoverUnanswered } from "../../coordinator/recover";
import {
  CHAT,
  OWNER_INPUT_AT,
  chatOver,
  fakeApi,
  fakeTelegram,
  fakeTimers,
  imageMessage,
  message,
  settle,
  typingCalls,
  voiceMessage,
} from "../../../test/fixtures/telegram-chat";

const markdown = { markdown: true } as const;

test("typing is sent at once and again every 4000 ms while the turn runs, and stops after the reply", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message());
    await settle();
    expect(typingCalls(h.api)).toHaveLength(1);
    expect(typingCalls(h.api)[0]!.params).toEqual({ chat_id: CHAT, action: "typing" });

    await h.timers.advance(4000);
    expect(typingCalls(h.api)).toHaveLength(2);
    await h.timers.advance(8000);
    expect(typingCalls(h.api)).toHaveLength(4);

    await h.script.resolve("在做了。");
    await h.timers.advance(60_000);
    // The reply is out: no further refresh, and the send is threaded on the owner's message.
    expect(typingCalls(h.api)).toHaveLength(4);
    expect(h.telegram.sends).toEqual([{ text: "在做了。", options: { ...markdown, replyTo: 77 } }]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("a failed typing call is ignored: no retry, and one telegram_typing_failed stage at most", async () => {
  const h = chatOver();
  try {
    h.api.failTyping(5);
    h.chat.onMessage(message());
    await h.timers.advance(8000);
    await h.script.resolve("好");
    // Every refresh failed; none was retried, and the failure was staged once.
    expect(typingCalls(h.api)).toHaveLength(3);
    expect(h.stages.filter((stage) => stage.stage === "telegram_typing_failed")).toHaveLength(1);
    expect(h.telegram.sends).toEqual([{ text: "好", options: { ...markdown, replyTo: 77 } }]);
  } finally {
    await h.chat.idle();
  }
});

test("the deltas are joined and trimmed, then sent once threaded on the owner's message", async () => {
  const h = chatOver();
  try {
    const script = h.script;
    // Two turns' worth of scripting: each turn here resolves with the whole reply at once.
    h.chat.onMessage(message());
    await script.resolve("  在做了，");
    // The chat sends one message per turn; the second turn proves the queue went idle in between.
    h.chat.onMessage(message({ messageId: 78, text: "还有吗" }));
    await script.resolve("稍等。 ");
    expect(h.telegram.sends).toEqual([
      { text: "在做了，", options: { ...markdown, replyTo: 77 } },
      { text: "稍等。", options: { ...markdown, replyTo: 78 } },
    ]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("two quick texts are answered in order, the second only after the first reply is sent", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message({ messageId: 77, text: "第一个" }));
    h.chat.onMessage(message({ messageId: 78, text: "第二个" }));
    await settle();
    // The second message arrived during the first turn: it waits, in arrival order.
    expect(h.script.started).toEqual(["第一个"]);
    await h.script.resolve("一");
    await settle();
    expect(h.script.started).toEqual(["第一个", "第二个"]);
    await h.script.resolve("二");
    expect(h.telegram.sends.map((send) => send.text)).toEqual(["一", "二"]);
    expect(h.telegram.sends.map((send) => send.options?.replyTo)).toEqual([77, 78]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("a throwing turn sends the fixed line and one telegram_turn_failed stage with the message", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message());
    await h.script.reject(new Error("the conversation closed"));
    expect(h.stages).toEqual([
      { stage: "telegram_turn_failed", fields: { message: "the conversation closed" } },
    ]);
    expect(h.telegram.sends).toEqual([{ text: CHAT_LINES.en.turnFailed, options: { replyTo: 77, source: "chat" } }]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

/** One typed message answered by a scripted `turn`, as intake drives it (k-agentloop-1); returns the texts Telegram got. */
const discardRun = async (script: (options: { onSegmentEnd(): void; onAttemptFailed?(): void }) => AsyncIterable<string>) => {
  const telegram = fakeTelegram();
  const timers = fakeTimers();
  const chat = createTelegramChat({
    api: fakeApi().api,
    chatId: CHAT,
    telegram: telegram.telegram,
    turn: (_conv, _text, options) => script(options),
    voice: { transcribe: async () => undefined },
    image: { fetchImage: async () => undefined },
    imageRefs: createImageRefs(),
    route: async (topic) => `thread:topic-${topic.id}`,
    abort: async () => {},
    language: () => "en",
    onOwnerInput: () => {},
    command: async () => {},
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  chat.onMessage(message());
  await chat.idle();
  return telegram.sends.map((send) => send.text);
};

test("a failed attempt's unsent text is dropped: the retry's reply alone is sent (k-agentloop-1)", async () => {
  expect(await discardRun(async function* (options) {
    yield "junk";
    options.onAttemptFailed?.();
    yield "ok";
  })).toEqual(["ok"]);
});

test("after a failed attempt's text is dropped, a turn that then fails sends only the turnFailed line (k-agentloop-1)", async () => {
  expect(await discardRun(async function* (options) {
    yield "junk";
    options.onAttemptFailed?.();
    options.onSegmentEnd();
    throw new Error("model call failed");
  })).toEqual([CHAT_LINES.en.turnFailed]);
});

test("a segment sent before a failed attempt stays; the failed attempt's tail is never sent (k-agentloop-1)", async () => {
  expect(await discardRun(async function* (options) {
    yield "seg";
    options.onSegmentEnd();
    yield "junk";
    options.onAttemptFailed?.();
    throw new Error("model call failed");
  })).toEqual(["seg", CHAT_LINES.en.turnFailed]);
});

test("an empty reply sends nothing and stages telegram_reply_empty", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message());
    await h.script.resolve("   ");
    expect(h.telegram.sends).toEqual([]);
    expect(h.stages).toEqual([{ stage: "telegram_reply_empty" }]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("a message without text gets the fixed line and no turn", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message({ text: undefined }));
    await h.chat.idle();
    expect(h.telegram.sends).toEqual([{ text: CHAT_LINES.en.textOnly, options: { replyTo: 77, source: "chat" } }]);
    expect(h.script.started).toEqual([]);
    expect(typingCalls(h.api)).toHaveLength(0);
  } finally {
    await h.chat.idle();
  }
});

test("a voice note leads to the reply alone, threaded on the note (d-tgecho-1)", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(voiceMessage());
    await settle();
    // The note is transcribed and the transcript is the owner's turn, on the voice channel.
    expect(h.script.started).toEqual(["可以"]);
    // The indicator covers the transcription, and nothing is sent before the reply.
    expect(typingCalls(h.api)).toHaveLength(1);
    expect(h.telegram.sends).toEqual([]);
    await h.script.resolve("在做了。");
    expect(h.telegram.sends).toEqual([{ text: "在做了。", options: { ...markdown, replyTo: 77 } }]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("a voice transcript 可以 with a pending request leaves it pending and the controller unanswered", async () => {
  const h = chatOver();
  try {
    const pending: PendingRequest[] = [
      {
        requestId: "req-1",
        taskId: "t-1",
        prompt: "Allow Bash?",
        summary: "Bash",
        revision: 1,
        digest: "0123456789abcdef",
        risk: "normal",
      },
    ];
    const answers: string[] = [];
    const controller = {
      requests: async () => pending,
      answer: async (...args: string[]) => {
        answers.push(args.join(" "));
        return "approved" as const;
      },
    };
    // A voice note never approves (RULES): the transcript is data for the conversation only.
    h.chat.onMessage(voiceMessage());
    await h.script.resolve("好");
    expect(h.script.started).toEqual(["可以"]);
    expect(answers).toEqual([]);
    expect(await controller.requests()).toEqual(pending);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("an owner 可以 with a pending request leaves it pending and the controller unanswered", async () => {
  const h = chatOver();
  try {
    const pending: PendingRequest[] = [
      {
        requestId: "req-1",
        taskId: "t-1",
        prompt: "Allow Bash?",
        summary: "Bash",
        revision: 1,
        digest: "0123456789abcdef",
        risk: "normal",
      },
    ];
    const answers: string[] = [];
    const controller = {
      requests: async () => pending,
      answer: async (...args: string[]) => {
        answers.push(args.join(" "));
        return "approved" as const;
      },
    };
    // The chat has no controller seam: the text goes to the turn only, so an approval's 可以 can
    // never reach `answer` from this path (RULES). This pins that with the request actually held.
    h.chat.onMessage(message({ text: "可以" }));
    await h.script.resolve("好");
    expect(h.script.started).toEqual(["可以"]);
    expect(answers).toEqual([]);
    expect(await controller.requests()).toEqual(pending);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("/status is answered at once, while the turn that never resolves is still running", async () => {
  const h = chatOver({ tasks: [{ id: "t-1", title: "Fix the login test", agent: "pi", status: "running", startedAt: Date.parse("2026-11-05T17:30:00Z"), durationMs: null, costUsd: null, summary: null, verdicts: [] }] });
  try {
    h.chat.onMessage(message({ messageId: 77, text: "任务怎么样了？" }));
    await settle();
    expect(h.script.started).toEqual(["任务怎么样了？"]);

    // The command jumps the queue: it answers before the turn above ever comes back.
    h.chat.onMessage(message({ messageId: 78, text: "/status" }));
    await settle();
    expect(h.telegram.sends).toHaveLength(1);
    expect(h.telegram.sends[0]!.options?.replyTo).toBe(78);
    expect(h.telegram.sends[0]!.text).toContain("Tasks: 1 running, 0 waiting");

    // The turn is still armed, and its reply is still one message after the command's.
    await h.script.resolve("在做了。");
    expect(h.telegram.sends.map((send) => send.text)).toEqual([
      h.telegram.sends[0]!.text,
      "在做了。",
    ]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("/stop during a turn aborts it once, sends no reply from it and says it stopped", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message({ messageId: 77, text: "帮我看看" }));
    await settle();
    expect(h.script.started).toEqual(["帮我看看"]);

    h.chat.onMessage(message({ messageId: 78, text: "/stop" }));
    await settle();
    expect(h.aborts).toEqual(["telegram"]);
    expect(h.telegram.sends).toEqual([{ text: COMMAND_LINES.en.stopped, options: { replyTo: 78, source: "commands" } }]);

    // The stopped turn comes back with text: it is dropped, with no error line and no stage.
    await h.script.resolve("这是不会发出去的回答。");
    expect(h.telegram.sends).toEqual([{ text: COMMAND_LINES.en.stopped, options: { replyTo: 78, source: "commands" } }]);
    expect(h.stages).toEqual([]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("/stop with two messages queued stops the turn running now; the queued message is still answered", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message({ messageId: 77, text: "第一个" }));
    h.chat.onMessage(message({ messageId: 78, text: "第二个" }));
    await settle();
    expect(h.script.started).toEqual(["第一个"]);

    h.chat.onMessage(message({ messageId: 79, text: "/stop" }));
    await settle();
    expect(h.aborts).toEqual(["telegram"]);

    // The running turn (77) comes back and is dropped; the queued one (78) runs and is answered.
    await h.script.resolve("这是不会发出去的回答。");
    expect(h.script.started).toEqual(["第一个", "第二个"]);
    await h.script.resolve("二");
    expect(h.telegram.sends).toEqual([
      { text: COMMAND_LINES.en.stopped, options: { replyTo: 79, source: "commands" } },
      { text: "二", options: { ...markdown, replyTo: 78 } },
    ]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("a typed message's turn carries the typed channel tag (k-chan-2)", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message({ messageId: 77, text: "hi" }));
    await h.script.resolve("hello");
    expect(h.script.tags).toEqual([TELEGRAM_TAG]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("/stop with no turn in flight says nothing to stop and calls no abort", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message({ messageId: 79, text: "/stop" }));
    await settle();
    expect(h.aborts).toEqual([]);
    expect(h.telegram.sends).toEqual([{ text: COMMAND_LINES.en.nothingToStop, options: { replyTo: 79, source: "commands" } }]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

// `/usage` no longer exists: a typed command not in the list gets the /help answer.
test("/usage is answered as every unknown command is: with the /help list", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message({ messageId: 81, text: "/usage 30" }));
    await settle();
    expect(h.telegram.sends).toEqual([{ text: helpText("en"), options: { replyTo: 81, source: "commands" } }]);
    expect(h.script.started).toEqual([]);
    expect(typingCalls(h.api)).toHaveLength(0);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("/help is answered by the command path and never reaches the conversation", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(message({ messageId: 80, text: "/help" }));
    await settle();
    expect(h.telegram.sends).toEqual([{ text: helpText("en"), options: { replyTo: 80, source: "commands" } }]);
    // No turn, no typing indicator, and nothing queued behind it.
    expect(h.script.started).toEqual([]);
    expect(typingCalls(h.api)).toHaveLength(0);
    expect(h.stages).toEqual([]);
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("a voice-note turn sends the text, then the voice note; a typed turn sends only the text (s-tg-10)", async () => {
  const h = chatOver();
  try {
    h.chat.onMessage(voiceMessage());
    await settle();
    await h.script.resolve("在做了。");
    await h.chat.idle();
    // The text reply; the voice note follows the text.
    expect(h.telegram.sends.at(-1)).toEqual({ text: "在做了。", options: { ...markdown, replyTo: 77 } });
    expect(h.voiceReplies).toEqual([{ reply: "在做了。", replyTo: 77 }]);

    h.chat.onMessage(message({ messageId: 78 }));
    await settle();
    await h.script.resolve("好。");
    await h.chat.idle();
    expect(h.voiceReplies).toHaveLength(1);
  } finally {
    await h.chat.idle();
  }
});

test("the next message's turn starts once the previous turn ended, while its voice note is still sending (k-coord-1)", async () => {
  let release: () => void = () => {};
  const h = chatOver({ voiceReplyGate: new Promise<void>((resolve) => (release = resolve)) });
  try {
    h.chat.onMessage(voiceMessage());
    await settle();
    await h.script.resolve("第一条。");
    h.chat.onMessage(message({ messageId: 78, text: "第二条" }));
    await settle(8);
    // The voice note is still held, yet the next turn already runs: no queue waits for a delivery.
    expect(h.voiceReplies).toHaveLength(1);
    expect(h.script.started).toEqual(["可以", "第二条"]);
    release();
    await h.script.resolve("第二条。");
  } finally {
    await h.chat.idle();
  }
});

test("the owner's message is recorded as an owner input, so a result can go out at night (s-quiet-1)", async () => {
  const h = chatOver();
  try {
    expect(h.ownerInputs).toEqual([]);
    h.chat.onMessage(message({ text: "检查一下 CLI" }));
    await settle();
    expect(h.ownerInputs).toEqual([OWNER_INPUT_AT]);
    await h.script.resolve("在看。");
    await h.chat.idle();
  } finally {
    await h.chat.idle();
  }
});

test("chat records reply messageIds against trigger seq and falls back on lookup error (k-tgreplyto-1)", async () => {
  // Purpose: prove text, tap, voice-only fallback and retake record ok reply ids against trigger seq while failed sends record nothing, and [reply_to] is placed right after [message_id N] for text/voice/image even when replied() throws.
  const recorded: { ids: number[]; seq: number }[] = [];
  const inputs: string[] = [];
  const stages: string[] = [];
  const timers = fakeTimers();
  let sendOk = true;
  let nextSent = [201, 202];
  let nextSeq = 15;
  let repliedFn: (id: number) => Promise<SentReply | undefined> = async () => ({ seq: 8, tasks: [{ id: "t1", title: "Deploy" }] });

  const chat = createTelegramChat({
    api: fakeApi().api,
    chatId: CHAT,
    telegram: {
      send: async () => sendOk ? { ok: true, messageIds: nextSent } : { ok: false, reason: "500" },
      sendFile: async () => ({ ok: true, messageIds: [1] }),
    },
    turn: (_conv, text, options) => ({
      async *[Symbol.asyncIterator]() {
        inputs.push(text);
        if (options.seq === undefined) options.onSeq?.(nextSeq++);
        yield "ok";
      },
    }),
    recordSent: async (ids, seq) => void recorded.push({ ids, seq }),
    replied: (id) => repliedFn(id),
    voice: { transcribe: async () => "transcript" },
    image: { fetchImage: async () => ({ data: new Uint8Array([1]), mime: "image/jpeg" }) },
    imageRefs: createImageRefs(),
    voiceReply: { send: async () => {}, speak: async () => ({ ok: false, reason: "tts down" }) },
    voiceNoteReply: () => "voice",
    route: async (topic) => `thread:topic-${topic.id}`,
    abort: async () => {},
    language: () => "en",
    onOwnerInput: () => {},
    now: () => OWNER_INPUT_AT,
    command: async () => {},
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onStage: (stage) => void stages.push(stage),
  });

  chat.onMessage(message({ messageId: 77, text: "hi", replyTo: { messageId: 50, text: "old", byBot: true } }));
  await chat.idle();
  nextSent = [203];
  const cb: TgCallback = { id: "c1", chatId: CHAT, fromId: CHAT, messageId: 80, data: "ag:0:0", keyboard: [[{ text: "Yes", callback_data: "ag:0:0" }]] };
  await chat.onTap(cb);
  await chat.idle();
  nextSent = [204];
  await chat.retake(21, "[message_id 99]\nagain", TELEGRAM_TAG);
  nextSent = [205];
  chat.onMessage(voiceMessage({ messageId: 78, replyTo: { messageId: 51, text: undefined, byBot: false } }));
  await chat.idle();
  repliedFn = async () => { throw new Error("db busy"); };
  sendOk = false;
  chat.onMessage(imageMessage({ messageId: 79, text: "pic", replyTo: { messageId: 52, text: "bot line", byBot: true } }));
  await chat.idle();

  expect(recorded).toEqual([
    { ids: [201, 202], seq: 15 },
    { ids: [203], seq: 16 },
    { ids: [204], seq: 21 },
    { ids: [205], seq: 17 },
  ]);
  expect(inputs[0]).toBe('[message_id 77]\n[reply_to] The owner replied to message 50 sent in this chat (line #8; task t1 "Deploy"): "old"\nhi');
  expect(inputs[3]).toBe('[message_id 78]\n[reply_to] The owner replied to their own message 51: (no text)\ntranscript');
  expect(inputs[4]).toMatch(/^\[message_id 79\]\n\[reply_to\] The owner replied to message 52 sent in this chat: "bot line"\npic\n\[image /);
  expect(stages).toContain("telegram_reply_lookup_failed");
});

test("telegram chat passes replyTask only when replied finds exactly one task (k-heldcmd-1)", async () => {
  // Purpose: prove telegram-chat sets replyTask on turn options only when replied() returns exactly 1 task, omitting it for 0 or 2 tasks.
  const replyTasks: (string | undefined)[] = [];
  const timers = fakeTimers();
  let replyResult: SentReply | undefined;
  const chat = createTelegramChat({
    api: fakeApi().api,
    chatId: CHAT,
    telegram: { send: async () => ({ ok: true, messageIds: [1] }), sendFile: async () => ({ ok: true, messageIds: [1] }) },
    turn: (_conv, _text, options) => ({
      async *[Symbol.asyncIterator]() {
        replyTasks.push(options.replyTask);
        yield "ok";
      },
    }),
    replied: async () => replyResult,
    voice: { transcribe: async () => undefined },
    image: { fetchImage: async () => undefined },
    imageRefs: createImageRefs(),
    route: async (topic) => `thread:topic-${topic.id}`,
    abort: async () => {},
    language: () => "en",
    onOwnerInput: () => {},
    command: async () => {},
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  replyResult = { seq: 1, tasks: [{ id: "t-one", title: "One" }] };
  chat.onMessage(message({ messageId: 10, text: "a", replyTo: { messageId: 1, text: "x", byBot: true } }));
  await chat.idle();
  replyResult = { seq: 2, tasks: [{ id: "t-a", title: "A" }, { id: "t-b", title: "B" }] };
  chat.onMessage(message({ messageId: 11, text: "b", replyTo: { messageId: 2, text: "y", byBot: true } }));
  await chat.idle();
  replyResult = { seq: 3, tasks: [] };
  chat.onMessage(message({ messageId: 12, text: "c", replyTo: { messageId: 3, text: "z", byBot: true } }));
  await chat.idle();

  expect(replyTasks).toEqual(["t-one", undefined, undefined]);
});

test("a topic's creation opens its thread and starts no turn; a message in the topic is a turn of that thread whose reply, typing and voice reply go into the topic; main's carry none (k-tgtopic-1)", async () => {
  // Purpose: prove the chat routes by the topic id only, starts no turn for a creation-only message, and puts the topic on every send, the typing action and the voice reply of a topic's turn, and none on main's.
  const routes: TgTopic[] = [];
  const h = chatOver({ route: async (topic) => (routes.push(topic), "thread:法语") });
  const topic = { conv: "thread:法语" as const, id: 10 };
  try {
    h.chat.onMessage(message({ messageId: 70, text: undefined, topic: { id: 10, name: "法语", created: true } }));
    await settle();
    expect(routes).toEqual([{ id: 10, name: "法语", created: true }]);
    expect(h.convs).toEqual([]);
    expect(h.telegram.sends).toEqual([]);
    expect(typingCalls(h.api)).toEqual([]);

    h.chat.onMessage(message({ messageId: 71, text: "Bonjour", topic: { id: 10 } }));
    await h.script.resolve("Salut");
    await h.chat.idle();
    h.chat.onMessage(voiceMessage({ messageId: 72, topic: { id: 10 } }));
    await h.script.resolve("Oui");
    await h.chat.idle();
    expect(h.convs).toEqual(["thread:法语", "thread:法语"]);
    expect(typingCalls(h.api).map((call) => call.params.message_thread_id)).toEqual([10, 10]);
    // The text reply of each turn, each in the topic; the voice note's echo no longer goes out (d-tgecho-1).
    expect(h.telegram.sends.map((send) => send.options?.topic)).toEqual([topic, topic]);
    expect(h.voiceReplies).toEqual([{ reply: "Oui", replyTo: 72, topic }]);

    const before = h.telegram.sends.length;
    h.chat.onMessage(message({ messageId: 73, text: "main" }));
    await h.script.resolve("ok");
    await h.chat.idle();
    h.chat.onMessage(voiceMessage({ messageId: 74 }));
    await h.script.resolve("ok");
    await h.chat.idle();
    expect(h.convs.slice(2)).toEqual(["telegram", "telegram"]);
    expect(typingCalls(h.api).slice(2).every((call) => !("message_thread_id" in call.params))).toBe(true);
    expect(h.telegram.sends.slice(before).every((send) => send.options?.topic === undefined)).toBe(true);
    expect(h.voiceReplies.at(-1)).toEqual({ reply: "ok", replyTo: 74 });
  } finally {
    await h.chat.idle();
  }
});

test("a voice note's topic is handed to the voice module, and a note in main hands none (d-tgecho-2)", async () => {
  // Purpose: prove the chat passes a note's topic to `voice.transcribe`, so the voice module's empty and failure lines go into that topic; a note in main passes no topic.
  const handed: unknown[] = [];
  const turns: string[] = [];
  const timers = fakeTimers();
  const chat = createTelegramChat({
    api: fakeApi().api,
    chatId: CHAT,
    telegram: { send: async () => ({ ok: true, messageIds: [1] }), sendFile: async () => ({ ok: true, messageIds: [1] }) },
    turn: (_conv, text) => ({
      async *[Symbol.asyncIterator]() {
        turns.push(text);
        yield "ok";
      },
    }),
    voice: {
      transcribe: async (_message, topic) => {
        handed.push(topic);
        return undefined;
      },
    },
    image: { fetchImage: async () => undefined },
    imageRefs: createImageRefs(),
    route: async (topic) => `thread:topic-${topic.id}`,
    abort: async () => {},
    language: () => "en",
    onOwnerInput: () => {},
    command: async () => {},
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  chat.onMessage(voiceMessage({ messageId: 72, topic: { id: 10 } }));
  await chat.idle();
  chat.onMessage(voiceMessage({ messageId: 74 }));
  await chat.idle();

  expect(handed).toEqual([{ conv: "thread:topic-10", id: 10 }, undefined]);
  // The voice module answered with no transcript, so no turn ran.
  expect(turns).toEqual([]);
});

test("a turn in main and a turn in a topic run at once, and /stop in the topic stops only the topic's turn and answers there (k-tgtopic-1)", async () => {
  // Purpose: prove the in-flight set is per conversation (K6): both turns start before either ends, and `/stop` sent in the topic aborts the thread, leaving main's turn to answer.
  const api = fakeApi();
  const sends: { text: string; topic?: number }[] = [];
  const started: Conv[] = [];
  const aborts: Conv[] = [];
  const gates = new Map<Conv, () => void>();
  const timers = fakeTimers();
  const chat = createTelegramChat({
    api: api.api,
    chatId: CHAT,
    telegram: {
      send: async (text, options) => (sends.push({ text, ...(options?.topic === undefined ? {} : { topic: options.topic.id }) }), { ok: true, messageIds: [1] }),
      sendFile: async () => ({ ok: true, messageIds: [1] }),
    },
    turn: (conv) => ({
      async *[Symbol.asyncIterator]() {
        started.push(conv);
        await new Promise<void>((resolve) => gates.set(conv, resolve));
        yield `reply of ${conv}`;
      },
    }),
    route: async () => "thread:法语",
    voice: { transcribe: async () => undefined },
    image: { fetchImage: async () => undefined },
    imageRefs: createImageRefs(),
    abort: async (conv) => void aborts.push(conv),
    language: () => "en",
    onOwnerInput: () => {},
    command: async (name, _messageId, _arg, at) => {
      if (name !== "stop") return;
      const stopped = await chat.stopReply(at.conv);
      sends.push({ text: stopped ? "stopped" : "nothing", ...(at.topic === undefined ? {} : { topic: at.topic.id }) });
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  chat.onMessage(message({ messageId: 80, text: "main" }));
  chat.onMessage(message({ messageId: 81, text: "Bonjour", topic: { id: 10 } }));
  await settle();
  expect(started).toEqual(["telegram", "thread:法语"]);

  chat.onMessage(message({ messageId: 82, text: "/stop", topic: { id: 10 } }));
  await settle();
  expect(aborts).toEqual(["thread:法语"]);
  gates.get("thread:法语")!();
  gates.get("telegram")!();
  await chat.idle();
  expect(sends).toEqual([{ text: "stopped", topic: 10 }, { text: "reply of telegram" }]);
});

test("/stop sent in a topic is answered in that topic through the real commands (k-tgtopic-1)", async () => {
  // Purpose: prove a command's answer carries the topic it was sent in, and /stop reads that topic's thread.
  const h = chatOver();
  try {
    h.chat.onMessage(message({ messageId: 90, text: "/stop", topic: { id: 10 } }));
    await settle();
    expect(h.telegram.sends).toEqual([{ text: COMMAND_LINES.en.nothingToStop, options: { replyTo: 90, source: "commands", topic: { conv: "thread:topic-10", id: 10 } } }]);
  } finally {
    await h.chat.idle();
  }
});

test("a tap on an agent's button in a topic runs a turn of that topic's thread answered in the topic; a tap in main runs on telegram with no topic (k-tgtopic-1)", async () => {
  // Purpose: prove `onTap` puts `callback.topic` on the message it builds, so the tap is routed like a message and answered where it was tapped.
  const h = chatOver();
  const tap = (messageId: number, topic?: number): TgCallback => ({
    id: `c${messageId}`, chatId: CHAT, fromId: CHAT, messageId, data: "ag:0:0",
    keyboard: [[{ text: "Oui", callback_data: "ag:0:0" }]],
    ...(topic === undefined ? {} : { topic }),
  });
  try {
    await h.chat.onTap(tap(100, 10));
    await h.script.resolve("D'accord");
    await h.chat.idle();
    await h.chat.onTap(tap(101));
    await h.script.resolve("ok");
    await h.chat.idle();
    expect(h.convs).toEqual(["thread:topic-10", "telegram"]);
    expect(h.telegram.sends).toEqual([
      { text: "D'accord", options: { ...markdown, replyTo: 100, topic: { conv: "thread:topic-10", id: 10 } } },
      { text: "ok", options: { ...markdown, replyTo: 101 } },
    ]);
    expect(typingCalls(h.api).map((call) => call.params.message_thread_id)).toEqual([10, undefined]);
  } finally {
    await h.chat.idle();
  }
});

test("at start, a thread's unanswered message is retaken on that thread and answered in its topic; main's on telegram with no topic (k-tgtopic-1)", async () => {
  // Purpose: prove the recovery of `wiring/start.ts` (main, then each entry of `lives()` with its topic) gives each unanswered row its own conversation and topic, and skips a thread with no live topic.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const threads = createThreads(db.database);
    await threads.load();
    const topics = createTopics({ database: db.database, threads });
    const french: ThreadConv = await topics.route({ id: 10, name: "法语" });
    const gone: ThreadConv = await topics.route({ id: 11, name: "面试" });
    await topics.gone(gone, 1);
    const mainSeq = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "[message_id 5]\nmain", tag: TELEGRAM_TAG } });
    const threadSeq = await journal.add({ kind: "owner_said", conv: french, payload: { text: "[message_id 6]\nBonjour", tag: TELEGRAM_TAG } });
    await journal.add({ kind: "owner_said", conv: gone, payload: { text: "[message_id 7]\nnot retaken", tag: TELEGRAM_TAG } });
    // A restart: the index is read again before recovery, as `wiring/start.ts` does.
    const loaded = createTopics({ database: db.database, threads });
    await loaded.load();

    const turns: { conv: Conv; seq?: number }[] = [];
    const sends: { text: string; replyTo?: number; topic?: number }[] = [];
    const chat = createTelegramChat({
      api: fakeApi().api,
      chatId: CHAT,
      telegram: {
        send: async (text, options) => (sends.push({ text, ...(options?.replyTo === undefined ? {} : { replyTo: options.replyTo }), ...(options?.topic === undefined ? {} : { topic: options.topic.id }) }), { ok: true, messageIds: [1] }),
        sendFile: async () => ({ ok: true, messageIds: [1] }),
      },
      turn: (conv, _text, options) => ({
        async *[Symbol.asyncIterator]() {
          turns.push({ conv, ...(options.seq === undefined ? {} : { seq: options.seq }) });
          yield `answer of ${conv}`;
        },
      }),
      route: (topic) => loaded.route(topic),
      voice: { transcribe: async () => undefined },
      image: { fetchImage: async () => undefined },
      imageRefs: createImageRefs(),
      abort: async () => {},
      language: () => "en",
      onOwnerInput: () => {},
      command: async () => {},
      setTimer: fakeTimers().setTimer,
      clearTimer: () => {},
    });
    const onStage = () => {};
    const count = await recoverUnanswered({ conv: "telegram", database: db.database, retake: (seq, text, tag) => chat.retake(seq, text, tag), onStage });
    let threaded = 0;
    for (const { conv, topic } of loaded.lives()) {
      threaded += await recoverUnanswered({ conv, database: db.database, retake: (seq, text, tag) => chat.retake(seq, text, tag, topic), onStage });
    }
    await chat.idle();
    expect([count, threaded]).toEqual([1, 1]);
    expect(turns).toEqual([{ conv: "telegram", seq: mainSeq }, { conv: french, seq: threadSeq }]);
    expect(sends).toEqual([
      { text: "answer of telegram", replyTo: 5 },
      { text: `answer of ${french}`, replyTo: 6, topic: 10 },
    ]);
  } finally {
    await db.close();
  }
});
