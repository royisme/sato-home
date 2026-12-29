// Purpose: verifies Telegram `/web` sends the single-use sign-in URL with `link_preview_options.is_disabled = true` and writes neither the URL nor its code into the journal, history or stage logs (k-proactive-1 rework).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelRig } from "../../../test/model-fixture";
import { createImageRefs } from "../../agent/image-refs";
import { MockTaskController } from "../../agent/mock-tasks";
import { createJournal } from "../../coordinator/journal";
import { createThreads } from "../../coordinator/threads";
import { openDb, type OpenedDb } from "../../db/open";
import type { Transcript } from "../../voice/stt";
import { convOfHash } from "../../../../webui/src/route";
import { startTelegramChannel } from "./telegram-channel";
import { createTopics } from "./telegram-topics";

const tempDirs: string[] = [];
const servers: { stop(close?: boolean): void }[] = [];
const opened: OpenedDb[] = [];

afterEach(async () => {
  for (const srv of servers.splice(0)) srv.stop(true);
  for (const db of opened.splice(0)) await db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test.each([false, true])("Telegram /web links to the right room (in topic=%s) and keeps the sign-in URL out of previews and logs", async (inTopic) => {
  const db = await openDb(":memory:");
  opened.push(db);
  const dir = mkdtempSync(join(tmpdir(), "ha-tg-web-"));
  tempDirs.push(dir);
  const journal = createJournal(db.database, () => Date.now());
  const threads = createThreads(db.database);
  const thread = await db.database.transaction((tx) => threads.open("Build log", tx));
  thread.apply();
  const topic = 42;
  await createTopics({ database: db.database, threads }).bind(thread.conv, topic);
  const nextPaths: (string | undefined)[] = [];
  const sentMessages: Record<string, unknown>[] = [];
  const journaledTexts: string[] = [];
  const stages: [string, Record<string, unknown> | undefined][] = [];

  let delivered = false;
  const fakeBotApi = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/getMe")) {
        return Response.json({ ok: true, result: { id: 1, is_bot: true, first_name: "Bot", has_topics_enabled: true } });
      }
      if (url.pathname.endsWith("/setMyCommands")) {
        return Response.json({ ok: true, result: true });
      }
      if (url.pathname.endsWith("/sendMessage")) {
        const body = (await req.json()) as Record<string, unknown>;
        sentMessages.push(body);
        return Response.json({ ok: true, result: { message_id: 99 } });
      }
      if (url.pathname.endsWith("/getUpdates")) {
        if (!delivered) {
          delivered = true;
          return Response.json({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 10, date: 1_700_000_000, chat: { id: 4242, type: "private" }, text: "/web",
                  ...(inTopic ? { is_topic_message: true, message_thread_id: topic } : {}),
                },
              },
            ],
          });
        }
        await new Promise((r) => setTimeout(r, 40));
        return Response.json({ ok: true, result: [] });
      }
      return Response.json({ ok: true, result: true });
    },
  });
  servers.push(fakeBotApi);

  const magicLink = "https://mac.tailnet.ts.net:8787/auth/magic?code=secret-magic-code-123";
  const channel = startTelegramChannel({
    env: { TELEGRAM_BOT_TOKEN: "12345:fake-bot-token", TELEGRAM_CHAT_ID: "4242" },
    baseUrl: `http://127.0.0.1:${fakeBotApi.port}`,
    controller: new MockTaskController(),
    intake: {
      owner: async function* () {},
      abort: async () => {},
    },
    threads,
    onSent: (full, source, _ids, _task, conv) => {
      journaledTexts.push(full);
      void journal.add({ kind: "agent_said", conv, payload: { full, source } });
    },
    speech: {
      stt: () => ({ write() {}, end() {}, close() {} }) as never,
      transcribe: async (): Promise<Transcript> => ({ empty: "dropped", spokenMs: 0 }),
      tts: async function* () {},
    },
    onApprovalAnswered: () => {},
    seenPath: join(dir, "seen.json"),
    database: db.database,
    presence: {
      reading: () => ({
        pageVisible: false,
        audioRunning: false,
        macIdleSeconds: 9999,
        recentSpeech: false,
        present: false,
        speaking: false,
      }),
      onOwnerInput: () => {},
    },
    conversation: { compact: async () => ({ outcome: "off" as const, beforeTokens: 0, afterTokens: 0 }) },
    journal,
    history: async () => ({ day: "2026-12-15", timeZone: "UTC", approvals: [], tasks: [] }),
    models: modelRig().choice,
    imageRefs: createImageRefs(),
    language: "en",
    voiceNoteReply: () => "text",
    saveVoiceNoteReply: () => {},
    issueWebLink: (nextPath) => {
      nextPaths.push(nextPath);
      return magicLink;
    },
    onStage: (s, f) => stages.push([s, f]),
  });

  await channel.load();
  channel.start();
  try {
    const deadline = Date.now() + 3_000;
    while (sentMessages.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sentMessages).toHaveLength(1);
    expect(nextPaths).toEqual([inTopic ? `/webui/#/${encodeURIComponent(thread.conv)}` : "/webui/"]);
    const nextUrl = new URL(nextPaths[0]!, magicLink);
    expect(convOfHash(nextUrl.hash)).toBe(inTopic ? thread.conv : null);
    expect(sentMessages[0]!.message_thread_id).toBe(inTopic ? topic : undefined);
    expect(String(sentMessages[0]!.text)).toContain(magicLink);
    expect(sentMessages[0]!.link_preview_options).toEqual({ is_disabled: true });

    expect(journaledTexts).toEqual([]);
    const events = await db.database.all<{ payload: string }>("SELECT payload FROM ha_events");
    expect(JSON.stringify(events)).not.toContain("secret-magic-code-123");
    expect(JSON.stringify(events)).not.toContain("/auth/magic");
    expect(JSON.stringify(stages)).not.toContain("secret-magic-code-123");
    expect(JSON.stringify(stages)).not.toContain("/auth/magic");
  } finally {
    await channel.stop();
  }
});
