// Purpose: over the fake Bot API, the channel's real router sends `/voicereply` to the menu (its
// keyboard comes back) and a `vr:b` tap to the menu's callback (one save, the message edited).

import { createJournal } from "../src/coordinator/journal";
import { createThreads } from "../src/coordinator/threads";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyHistory } from "../src/agent/history";
import { createImageRefs } from "../src/agent/image-refs";
import type { VoiceNoteReply } from "../src/config/schema";
import { openDb } from "../src/db/open";
import { startTelegramChannel, type TelegramChannel } from "../src/channels/telegram/telegram-channel";
import { startVoiceLoop, type VoiceLoop } from "../src/voice-loop";
import type { Transcript } from "../src/voice/stt";
import { fakeConversation, fakeStt, fakeTts, FakeClock, testIntake, testOwnerTurns } from "./harness";
import { startFakeTelegram } from "./fixtures/fake-telegram";
import { KEYS, setup } from "./m2-fixture";
import { modelRig } from "./model-fixture";

const CHAT = 42;
const TOKEN = "123:SECRET-TOKEN-xyz";

const eventually = async (reached: () => boolean | Promise<boolean>, label = "the condition") => {
  for (let round = 0; round < 400; round++) {
    if (await reached()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
};

test("/voicereply answers with the menu's keyboard and a vr:b tap reaches the menu's callback", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-reply-mode-"));
  let loop: VoiceLoop | undefined;
  let channel: TelegramChannel | undefined;
  try {
    const clock = new FakeClock("2026-11-05T19:00:00.000Z");
    const db = await openDb(":memory:");
    const tasks = await setup({ db });
    const llm = fakeConversation();
    const ownerTurns = testOwnerTurns({ conversation: llm.conversation, clock });
    const speech = { stt: fakeStt().create, transcribe: async (): Promise<Transcript> => ({ empty: "dropped", spokenMs: 0 }), tts: fakeTts(clock).synthesize };
    loop = startVoiceLoop({
      env: KEYS, database: db.database, conversation: llm.conversation, ownerTurns, speech, controller: tasks.controller,
      port: 0, mockDelayMs: 0, clock,
    });
    let mode: VoiceNoteReply = "voice";
    const saved: VoiceNoteReply[] = [];
    channel = startTelegramChannel({
      env: { ...KEYS, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: String(CHAT) },
      controller: tasks.controller,
      intake: testIntake(db.database, ownerTurns),
      threads: createThreads(db.database),
      speech,
      onApprovalAnswered: (requestId) => loop?.oralApprovalGone(requestId),
      models: modelRig().choice,
        imageRefs: createImageRefs(),
      language: "en",
      voiceNoteReply: () => mode,
      saveVoiceNoteReply: (next) => { saved.push(next); mode = next; },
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
      onStage: () => {},
    });
    channel.start();

    server.queue("getUpdates", {
      status: 200,
      body: { ok: true, result: [{ update_id: 10, message: { message_id: 5, text: "/voicereply", chat: { id: CHAT, type: "private" } } }] },
    });
    await eventually(() => server.calls.some((call) => call.method === "sendMessage"), "the menu");
    const sent = server.calls.find((call) => call.method === "sendMessage")!;
    expect(sent.body.text).toContain("How a voice note is answered: Voice only");
    const keyboard = sent.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] };
    expect(keyboard.inline_keyboard.map((row) => row[0]!.callback_data)).toEqual(["vr:b", "vr:v", "vr:t", "vr:x"]);
    expect(llm.submits).toHaveLength(0);

    server.queue("getUpdates", {
      status: 200,
      body: {
        ok: true,
        result: [{
          update_id: 11,
          callback_query: { id: "vr-cb", from: { id: CHAT }, data: "vr:b", message: { message_id: 9, chat: { id: CHAT, type: "private" } } },
        }],
      },
    });
    await eventually(() => server.calls.some((call) => call.method === "editMessageText"), "the edited menu");
    expect(saved).toEqual(["text_and_voice"]);
    const edit = server.calls.find((call) => call.method === "editMessageText")!;
    expect(edit.body.text).toContain("How a voice note is answered: Text and voice");
    await eventually(() => server.calls.some((call) => call.method === "answerCallbackQuery"), "the answer");
    expect(server.calls.find((call) => call.method === "answerCallbackQuery")!.body.text).toBe("Set to: Text and voice");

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
