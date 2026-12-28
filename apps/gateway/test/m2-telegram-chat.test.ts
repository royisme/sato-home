// The Telegram text turn end to end (s-tg-4): the channel module (`channels/telegram/telegram-channel.ts`)
// wires the poll's messages into `OwnerTurns.ownerText`, and the reply goes out as one message threaded
// on the owner's. A "可以" that arrives while the spoken approval window is open leaves the window
// open and the request pending — a text is data, never an answer (RULES) — and the page's
// `interceptFinal` is never in this path: nothing between the poll and the conversation touches it.

import { createJournal } from "../src/coordinator/journal";
import { createThreads } from "../src/coordinator/threads";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TELEGRAM_TAG, TELEGRAM_VOICE_TAG } from "../src/channels/telegram/telegram-tags";
import { turnStream } from "../src/agent/conversation-fixture";
import { config } from "../src/config";
import { createImageRefs } from "../src/agent/image-refs";
import { emptyHistory, readHistory } from "../src/agent/history";
import { openDb } from "../src/db/open";
import { MockTaskController } from "../src/agent/mock-tasks";
import { startVoiceLoop, type VoiceLoop } from "../src/voice-loop";
import { createNotifier } from "../src/reach/notify";
import { startTelegramChannel } from "../src/channels/telegram/telegram-channel";
import type { Transcript } from "../src/voice/stt";
import { COMMAND_MENU } from "../src/channels/telegram/telegram-commands";
import { QUIET_TAIL_MS } from "../src/voice/scheduler";
import { fakeConversation, fakeStt, fakeTts, FakeClock, openPage, testIntake, testOwnerTurns } from "./harness";
import { startFakeTelegram } from "./fixtures/fake-telegram";
import { KEYS, ROOT, QUIET, setup } from "./m2-fixture";
import type { ModelChoice } from "../src/agent/model-choice";
import { modelRig } from "./model-fixture";

const TOKEN = "123:SECRET-TOKEN-xyz";
const CHAT = 42;

/** Poll on real timers: the loop and the loopback server work between two looks. */
const eventually = async (reached: () => boolean | Promise<boolean>, label = "the condition") => {
  for (let round = 0; round < 400; round++) {
    if (await reached()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
};

/** The rig `run.ts` wires: the loop with a page, and the Telegram channel over the fake server. */
const rig = async (options: {
  baseUrl: string;
  seenPath: string;
  models?: ModelChoice;
  /** The voice note's decoder and batch transcription (s-tg-6): the real ffmpeg and Gemini are not here. */
  voice?: { decode(bytes: Uint8Array): Promise<Int16Array>; transcribe(pcm: Int16Array): Promise<Transcript> };
  /** Queued before the channel starts, so `setMyCommands` gets the answer a test scripts. */
  queue?: (method: string, response: { status: number; body: object }) => void;
  /** Today's rows for the channel (s-tg-14): the empty history keeps the card tick silent. */
  taskHistory?: boolean;
}) => {
  const clock = new FakeClock("2026-11-05T19:00:00.000Z");
  const db = await openDb(":memory:");
  const notifier = createNotifier({ database: db.database, now: () => clock.now(), quiet: QUIET });
  const tasks = await setup({ db, notifier });
  const stt = fakeStt();
  const tts = fakeTts(clock);
  const llm = fakeConversation();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  // As `run.ts` builds them (d-peers-1): one owner turn and one speech service, taken by both channels.
  const ownerTurns = testOwnerTurns({ conversation: llm.conversation, clock });
  // The page keeps the streaming fake; the finished note goes to the batch entry (d-tgvoice-2).
  const speech = {
    stt: stt.create,
    transcribe: options.voice?.transcribe ?? (async (): Promise<Transcript> => ({ empty: "dropped", spokenMs: 0 })),
    tts: tts.synthesize,
  };
  const loop: VoiceLoop = startVoiceLoop({
    env: KEYS,
    database: db.database,
    conversation: llm.conversation,
    ownerTurns,
    speech,
    controller: tasks.controller,
    approvals: tasks.approvals,
    notifier,
    port: 0,
    mockDelayMs: 0,
    clock,
  });
  const page = await openPage(clock, loop);
  // As `run.ts` builds it: one channel module, its send client, buttons, chat and poll (s-tg-4),
  // and the commands' own seams (s-tg-5).
  const channel = startTelegramChannel({
    env: { ...KEYS, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: String(CHAT) },
    controller: tasks.controller,
    intake: testIntake(db.database, ownerTurns),
    threads: createThreads(db.database),
    speech,
    onApprovalAnswered: (requestId) => loop.oralApprovalGone(requestId),
    models: options.models ?? modelRig().choice,
    imageRefs: createImageRefs(),
    language: "zh",
    voiceNoteReply: () => "text_and_voice",
    saveVoiceNoteReply: () => {},
    seenPath: options.seenPath,
    database: db.database,
    // The page's own reading: nothing is open in this rig, and that is all /status needs.
    presence: {
      reading: () => ({
        pageVisible: false,
        audioRunning: false,
        macIdleSeconds: 9999,
        recentSpeech: false,
        present: false,
        speaking: false,
      }),
      // The owner wrote: the moment is kept for the night rule (s-quiet-1).
      onOwnerInput: () => {},
    },
    conversation: llm.conversation,
    journal: createJournal(db.database),
    // No tasks on the fake clock's day, so the card tick (15 s of real time) stays silent here.
    history: (nowMs) => options.taskHistory
      ? readHistory(db.database, nowMs, config.quietHours.timeZone, ROOT)
      : Promise.resolve(emptyHistory(nowMs, "UTC")),
    baseUrl: options.baseUrl,
    ...(options.voice === undefined ? {} : { voice: { decode: options.voice.decode } }),
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  options.queue?.("setMyCommands", {
    status: 400,
    body: { ok: false, description: "Bad Request: bad commands" },
  });
  channel.start();
  return {
    clock,
    db,
    tasks,
    loop,
    page,
    llm,
    tts,
    channel,
    stages,
    async close() {
      page.close();
      await channel.stop();
      await loop.stop();
      await tasks.close();
      await db.close();
    },
  };
};

/** One text message from the owner's chat, as the Bot API delivers it. */
const textUpdate = (updateId: number, messageId: number, text: string) => ({
  update_id: updateId,
  message: { message_id: messageId, text, chat: { id: CHAT, type: "private" } },
});

/** One voice note from the owner's chat (s-tg-6), as the Bot API delivers it. */
const voiceUpdate = (updateId: number, messageId: number) => ({
  update_id: updateId,
  message: {
    message_id: messageId,
    voice: { file_id: "f1", duration: 3, file_size: 100 },
    chat: { id: CHAT, type: "private" },
  },
});

/** One button tap from the owner's chat, as the Bot API delivers it. */
const callbackUpdate = (updateId: number, messageId: number, id: string, data: string) => ({
  update_id: updateId,
  callback_query: {
    id,
    from: { id: CHAT },
    data,
    message: { message_id: messageId, chat: { id: CHAT, type: "private" } },
  },
});

/** One waiting task and its pending request, announced through the controller's own notify. */
const pendingApproval = async (h: Awaited<ReturnType<typeof rig>>) => {
  await h.page.until(() => h.loop.state().voice === "IDLE", "the page's turn");
  const taskId = await h.tasks.started();
  const prompt = await h.tasks.request(taskId, "req-1");
  await h.tasks.controller.notify(taskId, "approval_needed", prompt, "req-1");
};

/** The ask plays out and the page acknowledges it: the spoken window is open. */
const acknowledgedAsk = async (h: Awaited<ReturnType<typeof rig>>) => {
  await h.clock.advance(QUIET_TAIL_MS + 100);
  await h.page.until(() => h.tts.texts.some((text) => text.startsWith("需要你批准：")), "the host's approval ask");
  await h.clock.advance(1200);
  await h.page.until(() => h.page.notificationAcks.length === 1, "the page's ack of the ask");
  await h.clock.advance(1200);
};

const requestRow = (h: Awaited<ReturnType<typeof rig>>) =>
  h.db.database.get<{ status: string; answered_via: string | null; heard_text: string | null }>(
    "SELECT status, answered_via, heard_text FROM ha_requests WHERE id = 'req-1'",
  );

test("an owner text update turns into one typing indicator and then one threaded reply", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-chat-"));
  try {
    const h = await rig({ baseUrl: server.baseUrl, seenPath: join(directory, "seen.json") });
    try {
      h.llm.reply("在做了，稍等。");
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [textUpdate(10, 5, "任务怎么样了？")] } });
      await eventually(() => server.calls.some((call) => call.method === "sendMessage"), "the reply");

      const typing = server.calls.filter((call) => call.method === "sendChatAction");
      const sends = server.calls.filter((call) => call.method === "sendMessage");
      expect(typing).toHaveLength(1);
      expect(sends).toHaveLength(1);
      // The indicator came first, and the reply is threaded on the owner's message.
      expect(server.calls.indexOf(typing[0]!)).toBeLessThan(server.calls.indexOf(sends[0]!));
      expect(typing[0]!.body).toEqual({ chat_id: CHAT, action: "typing" });
      expect(sends[0]!.body).toMatchObject({
        chat_id: CHAT,
        text: "在做了，稍等。",
        reply_parameters: { message_id: 5, allow_sending_without_reply: true },
      });
      // The text went to the conversation as the owner's turn.
      expect(h.llm.submits).toEqual([{ text: "[message_id 5]\n任务怎么样了？" }]);
      // No stage field carries the token or the message body.
      expect(JSON.stringify(h.stages)).not.toContain(TOKEN);
      expect(JSON.stringify(h.stages)).not.toContain("任务怎么样了？");
    } finally {
      await h.close();
    }
  } finally {
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a Telegram channel with no voice loop answers a text through the owner turns it was given", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-chat-"));
  const db = await openDb(":memory:");
  // The peers of d-peers-1: a fake owner turn and a fake speech service, and no page at all.
  const texts: string[] = [];
  const turns = {
    ownerText: async function* (text: string) {
      texts.push(text);
      yield "在的。";
    },
  };
  const channel = startTelegramChannel({
    env: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: String(CHAT) },
    controller: new MockTaskController(),
    intake: testIntake(db.database, turns),
    threads: createThreads(db.database),
    speech: { stt: fakeStt().create, transcribe: async () => ({ empty: "dropped", spokenMs: 0 }), tts: fakeTts(new FakeClock()).synthesize },
    onApprovalAnswered: () => {},
    models: modelRig().choice,
    imageRefs: createImageRefs(),
    language: "zh",
    voiceNoteReply: () => "text_and_voice",
    saveVoiceNoteReply: () => {},
    seenPath: join(directory, "seen.json"),
    database: db.database,
    presence: { reading: () => ({ pageVisible: false, audioRunning: false, macIdleSeconds: 9999, recentSpeech: false, present: false, speaking: false }), onOwnerInput: () => {} },
    conversation: fakeConversation().conversation,
    journal: createJournal(db.database),
    history: async (nowMs) => emptyHistory(nowMs, "UTC"),
    baseUrl: server.baseUrl,
    onStage: () => {},
  });
  try {
    channel.start();
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [textUpdate(10, 5, "还在吗？")] } });
    await eventually(() => server.calls.some((call) => call.method === "sendMessage"), "the reply");
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("还在吗？");
    expect(server.calls.find((call) => call.method === "sendMessage")!.body).toMatchObject({
      chat_id: CHAT,
      text: "在的。",
      reply_parameters: { message_id: 5, allow_sending_without_reply: true },
    });
  } finally {
    await channel.stop();
    await db.close();
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a segment end sends the words before it as their own message and the rest after it", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-chat-"));
  try {
    const h = await rig({ baseUrl: server.baseUrl, seenPath: join(directory, "seen.json") });
    try {
      // The turn as a tool round makes it: words, then the round starts, then the rest (d-seg-1).
      h.llm.conversation.submit = (_text, options) => turnStream((async function* (): AsyncIterable<string> {
        yield "a";
        options?.onSegmentEnd?.();
        yield "b";
      })());
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [textUpdate(60, 5, "查一下")] } });
      await eventually(
        () => server.calls.filter((call) => call.method === "sendMessage").length === 2,
        "both messages of the reply",
      );

      const sends = server.calls.filter((call) => call.method === "sendMessage");
      expect(sends.map((call) => call.body.text)).toEqual(["a", "b"]);
      for (const send of sends) {
        expect(send.body).toMatchObject({
          chat_id: CHAT,
          reply_parameters: { message_id: 5, allow_sending_without_reply: true },
        });
      }
    } finally {
      await h.close();
    }
  } finally {
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a turn with no segment end still sends one message", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-chat-"));
  try {
    const h = await rig({ baseUrl: server.baseUrl, seenPath: join(directory, "seen.json") });
    try {
      h.llm.reply("在做了，稍等。");
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [textUpdate(61, 6, "任务怎么样了？")] } });
      await eventually(() => server.calls.some((call) => call.method === "sendMessage"), "the reply");

      const sends = server.calls.filter((call) => call.method === "sendMessage");
      expect(sends).toHaveLength(1);
      expect(sends[0]!.body).toMatchObject({
        chat_id: CHAT,
        text: "在做了，稍等。",
        reply_parameters: { message_id: 6, allow_sending_without_reply: true },
      });
    } finally {
      await h.close();
    }
  } finally {
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a voice note becomes an owner turn on the voice channel and never approves anything", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-chat-"));
  try {
    // The note's bytes live in the fake Bot API: the file path and the download are its own.
    server.addFile("f1", new Uint8Array([1, 2, 3]));
    const h = await rig({
      baseUrl: server.baseUrl,
      seenPath: join(directory, "seen.json"),
      voice: {
        decode: async () => new Int16Array(16000),
        transcribe: async () => ({ text: "可以" }),
      },
    });
    try {
      await pendingApproval(h);
      await acknowledgedAsk(h);
      expect(h.loop.state().oralApproval?.phase).toBe("open");

      // The owner speaks instead of typing: the note is transcribed and answered as a turn.
      h.llm.reply("好的，我知道了。");
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [voiceUpdate(30, 9)] } });
      await eventually(
        () => server.calls.filter((call) => call.method === "sendMessage").length === 1,
        "the reply",
      );

      const sends = server.calls.filter((call) => call.method === "sendMessage");
      // Only the reply is sent, threaded on the note; the transcript is not echoed (d-tgecho-1).
      expect(sends).toHaveLength(1);
      expect(sends[0]!.body).toMatchObject({
        chat_id: CHAT,
        text: "好的，我知道了。",
        reply_parameters: { message_id: 9, allow_sending_without_reply: true },
      });
      // The transcript reached the conversation as the owner's turn, on the voice channel.
      expect(h.llm.submits).toEqual([{ text: "[message_id 9]\n可以" }]);
      expect(TELEGRAM_VOICE_TAG).toContain("[telegram voice note]");
      // A voice note never approves (RULES): the row is untouched and the window stays open.
      expect(await requestRow(h)).toMatchObject({ status: "pending", answered_via: null, heard_text: null });
      expect(h.loop.state().oralApproval?.phase).toBe("open");
      expect(h.tasks.calls.filter((call) => call.startsWith("answer"))).toEqual([]);
    } finally {
      await h.close();
    }
  } finally {
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a Telegram 可以 with the window open leaves the request pending and the window open", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-chat-"));
  try {
    const h = await rig({ baseUrl: server.baseUrl, seenPath: join(directory, "seen.json") });
    try {
      await pendingApproval(h);
      await acknowledgedAsk(h);
      expect(h.loop.state().oralApproval?.phase).toBe("open");

      // The owner answers the ask by phone instead: the words are a text turn, nothing else.
      h.llm.reply("好的，我知道了。");
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [textUpdate(20, 6, "可以")] } });
      await eventually(() => server.calls.some((call) => call.method === "sendMessage"), "the reply");

      // The turn ran (the reply went out), but no answer was applied anywhere: the row is
      // untouched, `interceptFinal` was never called from this path (the window is still open),
      // and the executor's handle was never answered.
      expect(await requestRow(h)).toMatchObject({ status: "pending", answered_via: null, heard_text: null });
      await eventually(() => h.loop.state().oralApproval?.phase === "open", "the window still open");
      expect(h.tasks.calls.filter((call) => call.startsWith("answer"))).toEqual([]);
      // The words reached the model as an owner turn, tagged as phone text.
      expect(h.llm.submits).toEqual([{ text: "[message_id 6]\n可以" }]);
      expect(TELEGRAM_TAG).toContain("[telegram]");
    } finally {
      await h.close();
    }
  } finally {
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("/tasks and Detail work during a blocked turn; typed cancellation never calls cancel", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-tasks-"));
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  try {
    const h = await rig({ baseUrl: server.baseUrl, seenPath: join(directory, "seen.json"), taskHistory: true });
    const cancel = spyOn(h.tasks.controller, "cancel");
    try {
      const taskId = await h.tasks.started();
      // The channel uses the real clock; put the fixture task on that same day.
      await h.db.database.run("UPDATE ha_tasks SET created_at = ? WHERE id = ?", Date.now(), taskId);
      const submit = h.llm.conversation.submit;
      h.llm.conversation.submit = (text, options) => text === "hold"
        ? turnStream((async function* (): AsyncIterable<string> { await blocked; })())
        : submit(text, options);
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [textUpdate(50, 10, "hold")] } });
      await eventually(() => server.calls.some((call) => call.method === "sendChatAction"));
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [textUpdate(51, 11, "/tasks")] } });
      await eventually(() => server.calls.some((call) => call.method === "sendMessage"));
      const list = server.calls.find((call) => call.method === "sendMessage")!;
      expect(list.body.reply_markup).toMatchObject({ inline_keyboard: [[
        { callback_data: `tk:d:${taskId}` }, { callback_data: `tk:c:${taskId}:1` },
      ]] });
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [callbackUpdate(52, 11, "tasks-cb", `tk:d:${taskId}`)] } });
      await eventually(() => server.calls.some((call) => call.method === "answerCallbackQuery"));
      const sends = server.calls.filter((call) => call.method === "sendMessage");
      expect(sends).toHaveLength(2);
      expect(sends[1]!.body).toMatchObject({ reply_parameters: { message_id: 11 } });
      expect(String(sends[1]!.body.text)).toContain(taskId);
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [
        textUpdate(53, 12, "取消"), textUpdate(54, 13, "/cancel"),
      ] } });
      await eventually(() => server.calls.some((call) =>
        call.method === "sendMessage" && (call.body.reply_parameters as { message_id?: number })?.message_id === 13));
      release();
      await eventually(() => h.llm.submits.some((entry) => entry.text.endsWith("\n取消")));
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      release();
      cancel.mockRestore();
      await h.close();
    }
  } finally {
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("setMyCommands goes once at start with the command menu; a 400 leaves the channel running", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-chat-"));
  try {
    const h = await rig({
      baseUrl: server.baseUrl,
      seenPath: join(directory, "seen.json"),
      queue: (method, response) => server.queue(method, response),
    });
    try {
      await eventually(
        () => h.stages.some((line) => line.stage === "telegram_commands_failed"),
        "the commands failure",
      );
      const menu = server.calls.filter((call) => call.method === "setMyCommands");
      expect(menu).toHaveLength(1);
      expect(menu[0]!.body).toEqual({ commands: COMMAND_MENU });
      expect(COMMAND_MENU.map((entry) => entry.command)).toEqual([
        "status",
        "tasks",
        "verdicts",
        "approvals",
        "routines",
        "stop",
        "new",
        "compact",
        "model",
        "context",
        "web",
        "voicereply",
        "help",
      ]);
      // The stage says the reason and nothing about the token.
      expect(h.stages.filter((line) => line.stage === "telegram_commands_failed")).toHaveLength(1);
      expect(JSON.stringify(h.stages)).not.toContain(TOKEN);
      // The channel is still running: the next text is answered as before.
      h.llm.reply("在做了。");
      server.queue("getUpdates", {
        status: 200,
        body: { ok: true, result: [textUpdate(40, 8, "任务怎么样了？")] },
      });
      await eventually(
        () => server.calls.some((call) => call.method === "sendMessage"),
        "the reply",
      );
      const sends = server.calls.filter((call) => call.method === "sendMessage");
      expect(sends.at(-1)!.body).toMatchObject({ chat_id: CHAT, text: "在做了。" });
    } finally {
      await h.close();
    }
  } finally {
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("/new and /compact are answered at once while a Telegram turn never resolves", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-chat-"));
  try {
    const h = await rig({ baseUrl: server.baseUrl, seenPath: join(directory, "seen.json") });
    try {
      h.llm.hangNext();
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [textUpdate(50, 9, "hello")] } });
      await eventually(() => h.llm.submits.length === 1, "the hanging turn");
      server.queue("getUpdates", {
        status: 200,
        body: { ok: true, result: [textUpdate(51, 10, "/new"), textUpdate(52, 11, "/compact")] },
      });
      await eventually(
        () => server.calls.filter((call) => call.method === "sendMessage").length === 2,
        "both answers",
      );
      const sends = server.calls.filter((call) => call.method === "sendMessage");
      expect(sends[0]!.body).toMatchObject({ reply_parameters: { message_id: 10 } });
      expect(String((sends[0]!.body as { text: string }).text)).toContain("新对话");
      expect(String((sends[1]!.body as { text: string }).text)).toContain("1,200 → 300");
      // `/new` starts the Telegram history afresh (a `reset` row) and leaves the old conversation alone.
      expect(await createJournal(h.db.database).history("telegram", 12000)).toEqual([]);
      expect(h.llm.resets).toEqual([]);
      expect(h.llm.compacts).toBe(1);
      expect(h.llm.aborts).toBe(0);
    } finally {
      await h.close();
    }
  } finally {
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("/model stays responsive during a turn; layer, provider and model taps each edit and answer once", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-chat-"));
  try {
    const models = modelRig();
    const h = await rig({ baseUrl: server.baseUrl, seenPath: join(directory, "seen.json"), models: models.choice });
    try {
      h.llm.hangNext();
      server.queue("getUpdates", { status: 200, body: { ok: true, result: [textUpdate(60, 9, "hello")] } });
      await eventually(() => h.llm.submits.length === 1, "the hanging turn");
      // A model typed after /model is not read: the answer is the picker.
      server.queue("getUpdates", {
        status: 200,
        body: { ok: true, result: [textUpdate(61, 10, "/model gemini-3.5-flash")] },
      });
      await eventually(() => server.calls.some((call) => call.method === "sendMessage" && String(call.body.text).includes("模型")), "the picker");
      const picker = server.calls.filter((call) => call.method === "sendMessage").at(-1)!;
      expect(JSON.stringify(picker.body.reply_markup)).toContain("m:c");
      expect(models.applied).toEqual([]);

      server.queue("getUpdates", {
        status: 200,
        body: {
          ok: true,
          result: ["m:c", "m:c:r0", "m:c:r0:1"].map((data, index) => ({
            update_id: 62 + index,
            callback_query: {
              id: `cb-m-${index}`, from: { id: CHAT }, data,
              message: { message_id: 3, chat: { id: CHAT, type: "private" } },
            },
          })),
        },
      });
      await eventually(() => server.calls.filter((call) => call.method === "answerCallbackQuery").length === 3, "the taps");
      expect(models.applied).toEqual(["gemini-3.5-flash"]);
      expect(server.calls.filter((call) => call.method === "editMessageText")).toHaveLength(3);
      expect(server.calls.filter((call) => call.method === "answerCallbackQuery")).toHaveLength(3);
      expect(h.llm.aborts).toBe(0);
    } finally {
      await h.close();
    }
  } finally {
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
