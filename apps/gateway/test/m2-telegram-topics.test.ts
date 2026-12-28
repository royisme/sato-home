// Purpose: prove the Telegram channel reads the topic mode inside the awaited `load()` (k-tgtopic-1), so the delivery, which starts after it, finds a thread's port: with getMe saying topics are on, a thread's send goes into its topic; with getMe failing, load() still resolves and the thread has no port.
// Over the fake Bot API server and an in-memory database with the real migrations; the channel's poll is never started. No model.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyHistory } from "../src/agent/history";
import { createImageRefs } from "../src/agent/image-refs";
import { startTelegramChannel } from "../src/channels/telegram/telegram-channel";
import { createJournal } from "../src/coordinator/journal";
import { createThreads } from "../src/coordinator/threads";
import { openDb } from "../src/db/open";
import type { Transcript } from "../src/voice/stt";
import { fakeConversation, fakeStt, fakeTts, FakeClock, testIntake, testOwnerTurns } from "./harness";
import { startFakeTelegram, type FakeTelegramResponse } from "./fixtures/fake-telegram";
import { KEYS, setup } from "./m2-fixture";
import { modelRig } from "./model-fixture";

const CHAT = 42;
const TOKEN = "123:SECRET-TOKEN-xyz";

/** A channel over the fake server with one thread `法语` and no topic yet, loaded as `wiring/start.ts` loads it. */
async function loaded(getMe: FakeTelegramResponse) {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-topics-"));
  const db = await openDb(":memory:");
  const clock = new FakeClock("2026-11-16T09:00:00.000Z");
  const tasks = await setup({ db });
  const llm = fakeConversation();
  const ownerTurns = testOwnerTurns({ conversation: llm.conversation, clock });
  const threads = createThreads(db.database);
  await threads.load();
  const opened = await db.database.transaction((tx) => threads.open("法语", tx));
  opened.apply();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  server.queue("getMe", getMe);
  const channel = startTelegramChannel({
    env: { ...KEYS, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: String(CHAT) },
    controller: tasks.controller,
    intake: testIntake(db.database, ownerTurns),
    threads,
    speech: { stt: fakeStt().create, transcribe: async (): Promise<Transcript> => ({ empty: "dropped", spokenMs: 0 }), tts: fakeTts(clock).synthesize },
    onApprovalAnswered: () => {},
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
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  await channel.load();
  const close = async () => {
    await channel.stop();
    server.stop();
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  };
  return { server, channel, conv: opened.conv, stages, close };
}

test("after load() with topics on, a thread's pending send has a port and goes into its new topic", async () => {
  const h = await loaded({ status: 200, body: { ok: true, result: { id: 1, is_bot: true, first_name: "jarvis", has_topics_enabled: true, allows_users_to_create_topics: true } } });
  try {
    // No start(): the delivery runs before the poll, and the port must exist already.
    const port = h.channel.threadPort(h.conv);
    expect(port).toBeDefined();
    h.server.queue("createForumTopic", { status: 200, body: { ok: true, result: { message_thread_id: 77, name: "法语", icon_color: 7322096 } } });
    expect((await port!.send("Résultat prêt"))?.ok).toBe(true);
    const sent = h.server.calls.find((call) => call.method === "sendMessage");
    expect(sent?.body).toMatchObject({ chat_id: CHAT, text: "Résultat prêt", message_thread_id: 77 });
    expect(h.stages).toContainEqual({ stage: "telegram_topics", fields: { enabled: true, users_create: true } });
  } finally {
    await h.close();
  }
});

test("after load() with getMe failing, load() resolves, topics are off and the thread has no port", async () => {
  const h = await loaded({ status: 401, body: { ok: false, description: "Unauthorized" } });
  try {
    expect(h.channel.threadPort(h.conv)).toBeUndefined();
    expect(h.stages.filter((entry) => entry.stage === "telegram_topics_failed")).toHaveLength(1);
    expect(h.server.calls.map((call) => call.method)).toEqual(["getMe"]);
  } finally {
    await h.close();
  }
});
