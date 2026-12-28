// `/routines` end to end (s-routine-2), over the fake Bot API: a routine the voice tool kept is an
// enabled row, `/routines` answers with its Disable button, one tap disables the row and edits the
// message, the same tap again is stale, and a chat text — never a command — changes nothing. The
// help text and the phone's pinned command menu list the command.

import { createJournal } from "../src/coordinator/journal";
import { createThreads } from "../src/coordinator/threads";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createImageRefs } from "../src/agent/image-refs";
import { emptyHistory } from "../src/agent/history";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { outputText } from "../src/agent/conversation-fixture";
import { createTaskTools } from "../src/agent/tools";
import { MockTaskController } from "../src/agent/mock-tasks";
import { openDb } from "../src/db/open";
import { createNotifier } from "../src/reach/notify";
import { createRoutines } from "../src/reach/routines";
import { COMMAND_MENU, helpText } from "../src/channels/telegram/telegram-commands";
import { startTelegramChannel, type TelegramChannel } from "../src/channels/telegram/telegram-channel";
import { startVoiceLoop, type VoiceLoop } from "../src/voice-loop";
import type { Transcript } from "../src/voice/stt";
import { fakeConversation, fakeStt, fakeTts, FakeClock, testIntake, testOwnerTurns } from "./harness";
import { startFakeTelegram } from "./fixtures/fake-telegram";
import { KEYS, QUIET, setup } from "./m2-fixture";
import { modelRig } from "./model-fixture";

const CHAT = 42;
const TOKEN = "123:SECRET-TOKEN-xyz";

/** Poll on real timers, as the chat rig does: the loop and the channel work between two looks. */
const eventually = async (reached: () => boolean | Promise<boolean>, label = "the condition") => {
  for (let round = 0; round < 400; round++) {
    if (await reached()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
};

const textUpdate = (updateId: number, messageId: number, text: string) => ({
  update_id: updateId,
  message: { message_id: messageId, text, chat: { id: CHAT, type: "private" } },
});

const callbackUpdate = (updateId: number, data: string) => ({
  update_id: updateId,
  callback_query: {
    id: "rt-cb",
    from: { id: CHAT },
    data,
    message: { message_id: 9, chat: { id: CHAT, type: "private" } },
  },
});

// Purpose: /routines turns a voice-kept routine (the model's own text) off once; a replayed tap and a chat text change nothing.
test("/routines turns a voice-kept routine off once; a replayed tap and a chat text change nothing", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-routines-"));
  let loop: VoiceLoop | undefined;
  let channel: TelegramChannel | undefined;
  try {
    const clock = new FakeClock("2026-11-05T19:00:00.000Z");
    const db = await openDb(":memory:");
    const tasks = await setup({ db });
    const llm = fakeConversation();
    const routines = createRoutines({
      database: db.database,
      now: () => clock.now(),
      timeZone: QUIET.timeZone,
      notifier: createNotifier({ database: db.database, now: () => clock.now(), quiet: QUIET }),
      onStage: () => {},
    });

    // The owner agreed by voice: the tool keeps the row, enabled, and says so.
    const tools = createTaskTools(new MockTaskController(), "session-1", { routines });
    type AnyTool = { name: string; execute(args: Record<string, unknown>): Promise<ToolExecutionResult> };
    const addRoutine = (tools as unknown as readonly AnyTool[]).find((tool) => tool.name === "add_routine")!;
    const added = outputText(
      await addRoutine.execute({
        text: "review the open changes",
        title: "复查",
        repeat: "daily",
        time: "14:00",
      }),
    );
    expect(added).toContain("enabled");
    expect(added).not.toContain("disabled");
    const row = () =>
      db.database.get<{ enabled: number; kind: string; status: string }>(
        "SELECT enabled, kind, status FROM ha_reminders WHERE kind = 'task'",
      );
    expect(await row()).toMatchObject({ enabled: 1, kind: "task", status: "pending" });

    // As `run.ts` builds them (d-peers-1): one owner turn and one speech service, taken by both channels.
    const ownerTurns = testOwnerTurns({ conversation: llm.conversation, clock });
    const speech = { stt: fakeStt().create, transcribe: async (): Promise<Transcript> => ({ empty: "dropped", spokenMs: 0 }), tts: fakeTts(clock).synthesize };
    loop = startVoiceLoop({
      env: KEYS,
      database: db.database,
      conversation: llm.conversation,
      ownerTurns,
      speech,
      controller: tasks.controller,
      port: 0,
      mockDelayMs: 0,
      clock,
    });
    channel = startTelegramChannel({
      env: { ...KEYS, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: String(CHAT) },
      controller: tasks.controller,
      intake: testIntake(db.database, ownerTurns),
      threads: createThreads(db.database),
      speech,
      onApprovalAnswered: (requestId) => loop?.oralApprovalGone(requestId),
      models: modelRig().choice,
        imageRefs: createImageRefs(),
      language: "zh",
      voiceNoteReply: () => "text_and_voice",
      saveVoiceNoteReply: () => {},
      seenPath: join(directory, "seen.json"),
      database: db.database,
      presence: {
        reading: () => ({ pageVisible: false, audioRunning: false, macIdleSeconds: 9999, recentSpeech: false, present: false, speaking: false }),
        onOwnerInput: () => {},
      },
      conversation: llm.conversation,
      journal: createJournal(db.database),
      history: (nowMs) => Promise.resolve(emptyHistory(nowMs, "UTC")),
      baseUrl: server.baseUrl,
      routines,
      onStage: () => {},
    });
    channel.start();

    // /routines answers by code, with the row's Disable and Delete buttons.
    server.queue("getUpdates", {
      status: 200,
      body: { ok: true, result: [textUpdate(10, 5, "/routines")] },
    });
    await eventually(() => server.calls.some((call) => call.method === "sendMessage"), "the list");
    const sent = server.calls.find((call) => call.method === "sendMessage")!;
    expect(sent.body.text).toContain("例程：");
    expect(sent.body.text).toContain("已启用");
    expect(sent.body.text).not.toMatch(/enabled|rt-/);
    expect(sent.body.text).toContain("1. 复查 · 每天 14:00 · 已启用");
    expect(sent.body.text).not.toContain("review the open changes");
    const keyboard = sent.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] };
    expect(keyboard.inline_keyboard).toEqual([[
      { text: "1 停用", callback_data: keyboard.inline_keyboard[0]![0]!.callback_data },
      { text: "1 删除", callback_data: expect.stringMatching(/^rt:x:rt-.*:1$/) as unknown as string },
    ]]);
    const disable = keyboard.inline_keyboard[0]![0]!.callback_data;
    expect(disable).toMatch(/^rt:d:rt-.*:1$/);

    // One Disable tap: the row turns off, the message is edited into the fresh list.
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [callbackUpdate(11, disable)] } });
    await eventually(() => server.calls.some((call) => call.method === "editMessageText"), "the edited list");
    expect(await row()).toMatchObject({ enabled: 0 });
    const edit = server.calls.find((call) => call.method === "editMessageText")!;
    expect(edit.body.text).toContain("未启用");
    expect(edit.body.text).toContain("1. 复查 · 每天 14:00 · 未启用");
    expect(edit.body.text).not.toMatch(/disabled|rt-/);
    expect((edit.body.reply_markup as { inline_keyboard: { callback_data: string }[][] })
      .inline_keyboard[0]!.map((button) => button.callback_data))
      .toEqual([disable.replace("rt:d:", "rt:e:").replace(/:1$/, ":0"), disable.replace("rt:d:", "rt:x:").replace(/:1$/, ":0")]);

    // The same Disable button again: stale, answered as expired, the row untouched.
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [callbackUpdate(12, disable)] } });
    await eventually(
      () => server.calls.filter((call) => call.method === "answerCallbackQuery").length === 2,
      "the stale answer",
    );
    expect(server.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)!.body.text).toBe("已过期或已变更");
    expect(await row()).toMatchObject({ enabled: 0 });
    expect(server.calls.filter((call) => call.method === "editMessageText")).toHaveLength(1);

    // A chat text is a conversation turn, never a command: "enable" changes nothing.
    llm.reply("好的。");
    server.queue("getUpdates", {
      status: 200,
      body: { ok: true, result: [textUpdate(13, 6, "enable")] },
    });
    await eventually(() => llm.submits.length === 1, "the owner's turn");
    expect(llm.submits).toEqual([{ text: "[message_id 6]\nenable" }]);
    expect(await row()).toMatchObject({ enabled: 0 });

    // The help answer and the phone's pinned command menu both list the command.
    expect(helpText("zh")).toContain("/routines");
    expect(helpText("en")).toContain("/routines");
    expect(COMMAND_MENU.map((entry) => entry.command)).toContain("routines");
    await channel.stop();
    await loop.stop();
    await tasks.close();
    await db.close();
  } finally {
    await channel?.stop().catch(() => {});
    await loop?.stop().catch(() => {});
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
