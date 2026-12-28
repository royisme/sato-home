// The Telegram approval wiring end to end (s-tg-3): a pending approval escalates with its buttons,
// the fake Bot API server delivers the owner's callback_query, and the answer reaches the
// controller exactly as the page's does — `answered_via` says telegram, the message is edited to
// the result with the buttons gone, and the spoken window hears the request is gone. Modelled on
// m2-reach.test.ts's rig: the real controller and approvals bridge, the real loop, the fake server
// on loopback. Caller: `bun test`.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db/open";
import { taskTitle } from "../src/agent/task-model";
import { startVoiceLoop, type VoiceLoop } from "../src/voice-loop";
import { FIXED_LINES } from "../src/voice/fixed-lines";
import { createEscalation } from "../src/channels/telegram/telegram-escalate";
import { createNotifier } from "../src/reach/notify";
import { createTelegram } from "../src/channels/telegram/telegram";
import { createTelegramApproval } from "../src/channels/telegram/telegram-approval";
import { createTelegramApi } from "../src/channels/telegram/telegram-api";
import { createTelegramPoll } from "../src/channels/telegram/telegram-poll";
import { fakeConversation, fakeStt, fakeTts, FakeClock, testOwnerTurns } from "./harness";
import { startFakeTelegram } from "./fixtures/fake-telegram";
import { KEYS, QUIET, setup } from "./m2-fixture";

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

/** The rig `run.ts` wires: the loop, the escalation with its buttons, and the poll over them. */
const rig = async (options: { baseUrl: string; seenPath: string }) => {
  const clock = new FakeClock("2026-11-05T19:00:00.000Z");
  const db = await openDb(":memory:");
  const notifier = createNotifier({ database: db.database, now: () => clock.now(), quiet: QUIET });
  const tasks = await setup({ db, notifier });
  const stt = fakeStt();
  const tts = fakeTts(clock);
  const llm = fakeConversation();
  const loop: VoiceLoop = startVoiceLoop({
    env: KEYS,
    database: db.database,
    conversation: llm.conversation,
    ownerTurns: testOwnerTurns({ conversation: llm.conversation, clock }),
    controller: tasks.controller,
    approvals: tasks.approvals,
    notifier,
    port: 0,
    mockDelayMs: 0,
    clock,
    speech: { stt: stt.create, transcribe: async () => ({ empty: "dropped", spokenMs: 0 }), tts: tts.synthesize },
  });

  // As `run.ts` builds it: the escalation is the phone.
  const reach = createEscalation({
    notifier,
    telegram: createTelegram({ token: TOKEN, allowedChats: [CHAT], baseUrl: options.baseUrl }),
    requests: tasks.controller,
    // As `run.ts` reads it (s-done-1): the task's own name, `null` for a task without one.
    title: (taskId) => taskTitle(db.database, taskId),
    now: () => clock.now(),
    // The Telegram text follows the configured language (s-i18n-tg).
    language: () => "zh",
  });
  // As `run.ts`'s announce hook: the page shows the row, and a blocking approval goes out at once.
  tasks.controller.announceThrough((notification) => {
    loop.show(notification);
    if (notification.kind === "approval_needed") void reach.escalateApproval(notification);
  });

  // The poll (s-tg-2) over the approval buttons (s-tg-3): a tap answers through the controller and
  // the spoken window hears it, exactly as `run.ts` wires it.
  const api = createTelegramApi({ token: TOKEN, baseUrl: options.baseUrl });
  const gone: string[] = [];
  const poll = createTelegramPoll({
    api,
    allowedChats: [CHAT],
    handlers: {
      ...createTelegramApproval({
        api,
        controller: tasks.controller,
        onAnswered: (requestId) => {
          gone.push(requestId);
          loop.oralApprovalGone(requestId);
        },
        language: () => "zh",
        now: () => clock.now(),
      }),
      // s-tg-4's text turns are the channel module's wiring, tested in m2-telegram-chat.test.ts.
      onMessage: () => {},
    },
    seenPath: options.seenPath,
  });

  return {
    clock,
    db,
    tasks,
    loop,
    poll,
    gone,
    async close() {
      await poll.stop();
      await loop.stop();
      await tasks.close();
      await db.close();
    },
  };
};

test("a pending approval escalates with buttons; the owner's tap approves it and closes the spoken window", async () => {
  const server = startFakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-tg-"));
  try {
    const h = await rig({ baseUrl: server.baseUrl, seenPath: join(directory, "seen.json") });
    try {
      // One task and its pending approval, announced the way the controller announces it.
      const taskId = await h.tasks.started();
      await h.tasks.controller.record(taskId, { type: "init", sessionId: "session-1" });
      const prompt = await h.tasks.request(taskId, "req-1");
      await h.tasks.controller.notify(taskId, "approval_needed", prompt, "req-1");
      await eventually(() => server.calls.some((call) => call.method === "sendMessage"), "the escalation's message");

      // The escalation carried the buttons of the request it names (s-tg-3), and the note is in
      // the configured language (s-i18n-tg).
      const sent = server.calls.find((call) => call.method === "sendMessage")!;
      expect(sent.body.text).toContain(prompt);
      expect(sent.body.text).toContain(FIXED_LINES.zh.approvalNote);
      const buttons = (sent.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] })
        .inline_keyboard[0]!;
      expect(buttons.map((button) => button.text)).toEqual(["允许", "拒绝"]);

      h.poll.start();
      // The owner taps Allow: the fake delivers the callback_query the button named (message_id 1:
      // the escalation's message is the first this server ever sent).
      server.queue("getUpdates", {
        status: 200,
        body: {
          ok: true,
          result: [
            {
              update_id: 10,
              callback_query: {
                id: "cb-1",
                from: { id: CHAT },
                data: buttons[0]!.callback_data,
                message: { message_id: 1, chat: { id: CHAT, type: "private" } },
              },
            },
          ],
        },
      });
      await eventually(() => server.calls.some((call) => call.method === "answerCallbackQuery"), "the answered tap");

      // The request ended approved, on the telegram channel, as a page answer would.
      expect(
        await h.db.database.get<{ status: string; answered_via: string | null }>(
          "SELECT status, answered_via FROM ha_requests WHERE id = 'req-1'",
        ),
      ).toMatchObject({ status: "approved", answered_via: "telegram" });
      // The decided card left the chat (s-card-1): the tapped message is deleted, not edited, and
      // the toast carries the result line.
      const del = server.calls.find((call) => call.method === "deleteMessage");
      expect(del?.body).toEqual({ chat_id: CHAT, message_id: 1 });
      expect(server.calls.filter((call) => call.method === "editMessageText")).toEqual([]);
      const toast = server.calls.find((call) => call.method === "answerCallbackQuery");
      expect(toast?.body.text).toBe(FIXED_LINES.zh.approvalResult("allow"));
      expect(server.calls.filter((call) => call.method === "answerCallbackQuery")).toHaveLength(1);
      // The spoken window on the request closed: VoiceLoop.oralApprovalGone reached it (s-oral-4).
      expect(h.gone).toEqual(["req-1"]);
    } finally {
      await h.close();
    }
  } finally {
    server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
