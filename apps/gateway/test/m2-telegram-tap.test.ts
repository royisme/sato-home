// A tap on a button the agent made (k-chan-1), end to end over the fake Bot API: the channel's
// `telegram_send_message` puts host-made `ag:` data behind the labels, the poll hands the tapped
// message's keyboard over, the router sends `ag:` to the chat, and the tap is one owner turn whose
// input names the label; an approval tap and an unknown tag still go to the approval handler.

import { createJournal } from "../src/coordinator/journal";
import { createThreads } from "../src/coordinator/threads";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { emptyHistory } from "../src/agent/history";
import { createImageRefs } from "../src/agent/image-refs";
import { telegramTapInput } from "../src/channels/telegram/telegram-tags";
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

const callbackUpdate = (updateId: number, data: string, keyboard?: object) => ({
  update_id: updateId,
  callback_query: {
    id: `cb-${updateId}`,
    from: { id: CHAT },
    data,
    message: { message_id: 9, chat: { id: CHAT, type: "private" }, ...(keyboard === undefined ? {} : { reply_markup: keyboard }) },
  },
});

// Purpose: a tap on an agent-made button becomes one owner turn with the tap tag through the chat queue; the host's own callbacks still route as before.
test("a tap on an agent-made button becomes one owner turn with the tap tag through the chat queue; the host's own callbacks still route as before", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-tap-"));
  let loop: VoiceLoop | undefined;
  let channel: TelegramChannel | undefined;
  try {
    const clock = new FakeClock("2026-11-05T19:00:00.000Z");
    const db = await openDb(":memory:");
    const tasks = await setup({ db });
    const llm = fakeConversation();
    // As `run.ts` builds them (d-peers-1): one owner turn and one speech service, taken by both channels.
    const ownerTurns = testOwnerTurns({ conversation: llm.conversation, clock });
    const speech = { stt: fakeStt().create, transcribe: async (): Promise<Transcript> => ({ empty: "dropped", spokenMs: 0 }), tts: fakeTts(clock).synthesize };
    loop = startVoiceLoop({
      env: KEYS, database: db.database, conversation: llm.conversation, ownerTurns, speech, controller: tasks.controller,
      port: 0, mockDelayMs: 0, clock,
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
      featuresRoot: directory,
      onStage: () => {},
    });
    channel.start();

    // The agent's message with two buttons: the data behind them is the host's own.
    const send = channel.tools.tools().find((tool) => tool.name === "telegram_send_message") as ToolRegistration;
    // The call names the owner conversation (id 0), as the harness passes it to every tool (k-tgtopic-1).
    await send.execute({ text: "Which one?", buttons: [["Tea", "Coffee"]] } as never, { conversationId: 0 } as never, undefined as never);
    const sent = server.calls.find((call) => call.method === "sendMessage" && call.body.text === "Which one?")!;
    expect(sent.body.chat_id).toBe(CHAT);
    const keyboard = sent.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] };
    expect(keyboard.inline_keyboard).toEqual([[{ text: "Tea", callback_data: "ag:0:0" }, { text: "Coffee", callback_data: "ag:0:1" }]]);

    // The owner taps Coffee: answered at once, then one owner turn naming the label and the message.
    llm.reply("好的，咖啡。");
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [callbackUpdate(20, "ag:0:1", keyboard)] } });
    await eventually(() => llm.submits.length === 1, "the tap's turn");
    expect(llm.submits).toEqual([{ text: telegramTapInput("Coffee", 9) }]);
    await eventually(() => server.calls.some((call) => call.method === "sendMessage" && call.body.text === "好的，咖啡。"), "the reply");
    const reply = server.calls.find((call) => call.method === "sendMessage" && call.body.text === "好的，咖啡。")!;
    expect(reply.body.reply_parameters).toEqual({ message_id: 9, allow_sending_without_reply: true });
    const answers = () => server.calls.filter((call) => call.method === "answerCallbackQuery");
    expect(answers().map((call) => call.body)).toEqual([{ callback_query_id: "cb-20" }]);

    // The host's own callbacks route as before: an approval tap and an unknown tag go to the
    // approval handler, which answers them as expired; neither is a turn.
    server.queue("getUpdates", { status: 200, body: { ok: true, result: [callbackUpdate(21, "ap:req-1:1:abcd:approve"), callbackUpdate(22, "zz:1")] } });
    await eventually(() => answers().length === 3, "the approval handler's answers");
    for (const call of answers().slice(1)) expect(call.body.text).toBeString();
    expect(llm.submits).toHaveLength(1);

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
