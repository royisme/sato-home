// The reach scenarios S6 and S8 of docs/phase-1.md section 5, with the real notification rows, the
// real contact task, the real loop (gateway, scheduler, Turn) and the Telegram wire faked at
// `fetch` (no socket, s-flaky-1). Caller: `bun test`. The executor is the m2 fixture's scripted
// stream, the clock is the harness's fake one; no provider, no child and no real Telegram call is
// reached.
//
// The contact task's phase is driven by the test (contact.test.ts does the same): `sleepUntil` on a
// fake clock is the one thing Pi Durable's own timer cannot be woken on, so the test advances the
// clock and runs the phase the stored checkpoint names. Everything below the phase — the scheduler,
// the page's playback ack, the telegram text — is the production wiring.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config";
import { QUIET_TAIL_MS } from "../src/voice/scheduler";
import { createContactTask } from "../src/reach/contact";
import { createEscalation } from "../src/channels/telegram/telegram-escalate";
import { createNotifier, type Notifier } from "../src/reach/notify";
import { createPresence } from "../src/reach/presence";
import { createReminders } from "../src/reach/reminders";
import { createTelegram } from "../src/channels/telegram/telegram";
import { driveTask } from "../src/agent/run-task";
import { openDb } from "../src/db/open";
import { taskTitle } from "../src/agent/task-model";
import { startVoiceLoop, type VoiceLoop } from "../src/voice-loop";
import type { Notification } from "../src/types";
import { fakeConversation, fakeStt, fakeTts, FakeClock, openPage, testOwnerTurns } from "./harness";
import { KEYS, QUIET, setup, until } from "./m2-fixture";
import { advanceUntil, attempt, eventually, fakeTelegram } from "./m2-reach-runtime";

/** 23:30 in Toronto (2026-11-06 04:30Z): inside the quiet window. */
const NIGHT = "2026-11-06T04:30:00.000Z";
/** 08:00 in Toronto exactly, the end of the quiet window. */
const MORNING = "2026-11-06T13:00:00.000Z";
const MINUTE = 60 * 1000;

/**
 * The real path of `main.ts` `run()`, with the m2 fixture's controller under it: the loop's
 * scheduler is the voice channel, the notifier holds the rows, the contact task speaks them and the
 * escalation sends one text. The contact task is not started as a durable task: the test drives its
 * phase, which is the one part a fake clock cannot wake by itself.
 */
const setupReach = async (
  options: { path?: string; at?: string; telegram?: { fetch: typeof fetch } } = {},
) => {
  const db = await openDb(options.path ?? ":memory:");
  const clock = new FakeClock(options.at ?? "2026-11-05T19:00:00.000Z");
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const stage = (name: string, fields?: Record<string, unknown>) =>
    void stages.push(fields === undefined ? { stage: name } : { stage: name, fields });
  const notifier: Notifier = createNotifier({ database: db.database, now: () => clock.now(), quiet: QUIET });
  const presence = createPresence({ now: () => clock.now(), idleSeconds: () => 0 });
  // As `run()` does: the reminders are rows the loop's own 30 s loop fires (p-e).
  const reminders = createReminders({
    database: db.database,
    notifier,
    now: () => clock.now(),
    timeZone: QUIET.timeZone,
  });
  const tasks = await setup({ db, notifier });
  const stt = fakeStt();
  const tts = fakeTts(clock);
  const llm = fakeConversation();
  const announced: Notification[] = [];
  // These scenarios are about reach: the self-wake writes an input row of `self` that only the
  // coordinator delivers (k-self-1), so it is off here and back on at `close`.
  const wakeEvery = config.wake.everyMinutes;
  config.wake.everyMinutes = 0;

  // The escalation is the phone: as in `main.ts`, it is built after the loop.
  const loop: VoiceLoop = startVoiceLoop({
    env: KEYS,
    database: db.database,
    conversation: llm.conversation,
    ownerTurns: testOwnerTurns({ conversation: llm.conversation, clock, onStage: stage }),
    controller: tasks.controller,
    approvals: tasks.approvals,
    notifier,
    presence,
    reminders,
    port: 0,
    mockDelayMs: 0,
    clock,
    speech: { stt: stt.create, transcribe: async () => ({ empty: "dropped", spokenMs: 0 }), tts: tts.synthesize },
    onStage: stage,
  });
  const reach = createEscalation({
    notifier,
    telegram: createTelegram({
      token: "telegram-test-token",
      allowedChats: [42],
      ...(options.telegram === undefined ? {} : { fetch: options.telegram.fetch }),
    }),
    requests: tasks.controller,
    // As `run.ts` reads it (s-done-1): the task's own name, `null` for a task without one.
    title: (taskId) => taskTitle(db.database, taskId),
    now: () => clock.now(),
    language: () => "en",
    onStage: stage,
  });
  const contactTask = createContactTask({
    notifier,
    presence,
    scheduler: { requestAnnouncement: (batch) => loop.speak(batch) },
    now: () => clock.now(),
    quiet: QUIET,
    onExhausted: (notification) => reach.onExhausted(notification),
    sendText: (notification) => reach.sendText(notification),
  });
  // As `main.ts`'s announce hook: the status view shows the row, and a blocking approval goes to
  // the phone at once. The test drives the row's contact itself.
  tasks.controller.announceThrough((notification) => {
    announced.push(notification);
    loop.show(notification);
    if (notification.kind === "approval_needed") void reach.escalateApproval(notification);
  });

  /** Start one task and run it to a scripted completion with the checks passing. */
  const completed = async (requestKey = "session-1:call-1"): Promise<string> => {
    const taskId = await tasks.started(requestKey);
    const drive = driveTask(tasks.deps, taskId);
    await until(() => tasks.streams.length === 1);
    tasks.stream.push({ type: "init", sessionId: "session-1" });
    await until(async () => (await tasks.taskRow(taskId))?.state === "running");
    tasks.stream.push({ type: "result", ok: true, text: "checks pass", costUsd: 0.02 });
    await drive;
    await until(async () => (await tasks.taskRow(taskId))?.state === "completed");
    return taskId;
  };

  /** The page connects and says it is visible with its audio running (page.html's `client_state`). */
  const connect = async () => {
    const page = await openPage(clock, loop);
    page.ws.send(
      JSON.stringify({
        type: "client_state",
        visible: true,
        audioContextState: "running",
        aec: {},
      }),
    );
    await until(() => presence.reading().present);
    return page;
  };

  return {
    db,
    clock,
    notifier,
    presence,
    reminders,
    tasks,
    stt,
    tts,
    llm,
    loop,
    reach,
    contactTask,
    announced,
    stages,
    completed,
    connect,
    attempt: (id: string, attemptAt = 0) => attempt(contactTask, id, attemptAt),
    /** The pending approval row the executor's request makes: a notice for a request that is not pending is never written. */
    approvalRow: (taskId: string, id = "req-1") =>
      db.database.run(
        `INSERT INTO ha_requests
          (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt, status, expires_at, created_at)
         VALUES (?, ?, 'approval', 1, NULL, '[]', ?, 'ask', 'pending', ?, ?)`,
        id, taskId, "0".repeat(64), clock.now() + 48 * 3_600_000, clock.now(),
      ),
    row: (id: string) => notifier.get(id),
    async close() {
      await loop.stop();
      await tasks.close();
      await db.close();
      config.wake.everyMinutes = wakeEvery;
    },
  };
};

test("S6: with no page the completion is texted once, exhausted retries escalate, and the row waits for the owner's return", async () => {
  const telegram = fakeTelegram();
  const h = await setupReach({ telegram });
  try {
    const taskId = await h.completed();
    const row = h.announced[0]!;
    // Nobody is there: the row is a pending record and nothing was spoken.
    expect(await h.row(row.id)).toMatchObject({ status: "pending", attemptCount: 0 });
    expect(h.tts.texts).toEqual([]);

    // The first attempt finds the owner away: the row goes to the phone at once and stays live.
    const first = await h.attempt(row.id, 0);
    expect(first.sleep).toEqual({
      until: h.clock.now() + 15 * MINUTE,
      checkpoint: { phase: "attempt", attempt: 1 },
    });
    expect(await h.row(row.id)).toMatchObject({ status: "pending", attemptCount: 1 });
    // The attempt awaits the send and the sent mark; with the wire at `fetch` both are done when
    // it resolves (the old `eventually` poll masked a transport that sometimes never delivered).
    expect((await h.row(row.id))?.telegramSentAt).toBe(h.clock.now());
    expect(telegram.texts).toHaveLength(1);
    // The phone's prefix is the task's own name — no title, so the first 8 characters of its id,
    // never the whole uuid (s-done-1).
    expect(telegram.texts[0]).toBe(`${taskId.slice(0, 8)}: checks pass.`);

    // The three gaps: 15, 30 and 60 minutes, each used up with nobody there, no second text.
    await h.clock.advance(15 * MINUTE);
    const second = await h.attempt(row.id, 1);
    expect(second.sleep).toEqual({
      until: h.clock.now() + 30 * MINUTE,
      checkpoint: { phase: "attempt", attempt: 2 },
    });
    await h.clock.advance(30 * MINUTE);
    const third = await h.attempt(row.id, 2);
    expect(third.sleep).toEqual({
      until: h.clock.now() + 60 * MINUTE,
      checkpoint: { phase: "attempt", attempt: 3 },
    });

    // The fourth attempt ends the contact and escalates without another text.
    await h.clock.advance(60 * MINUTE);
    const last = await h.attempt(row.id, 3);
    expect(last.sleep).toBeUndefined();
    expect(last.terminal).toEqual({ status: "completed", result: null });
    expect(await h.row(row.id)).toMatchObject({ status: "escalated", attemptCount: 4 });
    expect(telegram.texts).toHaveLength(1);
    // Nothing was ever said out loud.
    expect(h.tts.texts).toEqual([]);

    // The owner comes back: the status view has the row, and nothing was said by the host.
    const page = await h.connect();
    await h.clock.advance(QUIET_TAIL_MS + 100);
    await page.until(
      () =>
        ((page.received.filter((message) => message.type === "state").at(-1)?.notifications as
          | Notification[]
          | undefined) ?? []).length === 1,
      "the notification in the status view",
    );
    page.close();
  } finally {
    await h.close();
  }
});

test("S8: a completion waits for the quiet moment, a barge-in sends the row back to pending, the retry is heard", async () => {
  const h = await setupReach();
  const page = await h.connect();
  try {
    // The owner is speaking and keeps speaking: the completion is written, nothing is said.
    await page.beginSpeech();
    await page.until(() => h.loop.state().voice === "USER_SPEAKING", "the owner speaking");
    await h.completed();
    const row = h.announced[0]!;
    expect(await h.row(row.id)).toMatchObject({ status: "pending" });
    const pending = h.attempt(row.id, 0);
    await h.clock.advance(2000);
    expect(h.loop.state().voice).toBe("USER_SPEAKING");
    expect(h.llm.announcements).toHaveLength(0);

    // The owner stops: an empty reply, and the announcement waits for the quiet tail after IDLE.
    h.stt.say("thanks");
    h.llm.reply("");
    h.llm.announceReply("The task finished.");
    // 1000 ms of audio, then a chunk still far in TTS: the announcement is unfinished when cut.
    h.tts.script("The task finished.", [{ bytes: 32_000 }, { bytes: 3200, delayMs: 3000 }]);
    await page.endSpeech();
    await page.until(() => h.llm.submits.length === 1, "the owner's submit");
    await page.until(() => h.loop.state().voice === "IDLE", "the reply over");
    const idleAt = h.clock.now();

    await h.clock.advance(1400);
    expect(h.llm.announcements).toHaveLength(0);
    for (let step = 0; step < 20 && !h.tts.texts.includes("The task finished."); step++) {
      await h.clock.advance(100);
    }
    await page.until(() => h.tts.texts.includes("The task finished."), "the announcement");
    const announcedAt = h.tts.calls.find((call) => call.text === "The task finished.")!.at;
    expect(announcedAt - idleAt).toBeGreaterThanOrEqual(QUIET_TAIL_MS);
    expect(h.llm.announcements[0]![0]).toMatchObject({ id: row.id, kind: "completed" });

    // The owner cuts the announcement off: the row is pending again, one attempt more, +15 min.
    await page.until(() => page.audio.length >= 1, "the announcement's audio");
    await h.clock.advance(450);
    h.stt.say("stop that");
    await page.beginSpeech();
    // The owner's first words, not the sound, cut the announcement (d-noise-1).
    h.stt.interim("stop");
    await page.until(
      () => h.stages.some((line) => line.stage === "announcement_interrupted"),
      "the interrupted announcement",
    );
    const cut = await pending;
    const cutRow = (await h.row(row.id))!;
    expect(cut.sleep).toEqual({
      until: cutRow.nextRetryAt!,
      checkpoint: { phase: "attempt", attempt: 1 },
    });
    expect(cutRow).toMatchObject({ status: "pending", attemptCount: 1 });
    // The retry is the 15-minute gap after the interrupted attempt.
    expect(cutRow.nextRetryAt! - h.clock.now()).toBeLessThanOrEqual(15 * MINUTE);
    expect(cutRow.nextRetryAt! - h.clock.now()).toBeGreaterThan(14 * MINUTE);
    await page.endSpeech();
    await page.until(() => h.loop.state().voice === "IDLE", "the barge-in over");

    // 15 minutes later the retry is spoken and the page's `ack` closes the row. The page stays
    // connected the whole time: an idle voice connection is never closed.
    await h.clock.advance(15 * MINUTE);
    h.llm.announceReply("The task finished.");
    h.tts.script("The task finished.", [{ bytes: 3200 }]);
    const retry = h.attempt(row.id, 1);
    await advanceUntil(h.clock, () => page.audio.length >= 1, "the retry's audio");
    await advanceUntil(h.clock, () => page.notificationAcks.includes(row.id), "the page's ack");
    expect(await retry).toEqual({ terminal: { status: "completed", result: null } });
    expect(await h.row(row.id)).toMatchObject({ status: "acknowledged", attemptCount: 1 });
    expect(page.notificationAcks.filter((id) => id === row.id)).toHaveLength(1);
  } finally {
    page.close();
    await h.close();
  }
});

test("a reminder is fired by the 30 s loop and reaches the owner through the same contact path", async () => {
  const h = await setupReach();
  try {
    // 14:00 in Toronto, one hour before the reminder is due.
    const added = await h.reminders.add("call mom", h.clock.now() + 60 * MINUTE);
    expect(added.added).toBe(true);

    // One pass of the loop before its time: nothing is fired, nothing is announced.
    await h.clock.advance(30_000);
    expect(h.announced).toEqual([]);
    expect(await h.notifier.list()).toEqual([]);

    // Its time: the loop fires it into a notification row and announces it through the hook a
    // task's result takes, with no Pi task and no model call in between.
    await h.clock.advance(60 * MINUTE);
    await until(() => h.announced.length === 1);
    const notification = h.announced[0]!;
    expect(notification).toMatchObject({ kind: "reminder", text: "Reminder: call mom" });
    expect(notification.taskId).toStartWith("reminder:");
    expect(await h.row(notification.id)).toMatchObject({ status: "pending", priority: 2 });
    const fired = await h.db.database.get<{ status: string; fired_at: number | null }>(
      "SELECT status, fired_at FROM ha_reminders WHERE text = ?",
      "call mom",
    );
    expect(fired?.status).toBe("fired");
    // Fired by the pass that found it due, not by the end of the advance.
    expect(fired?.fired_at).toBeGreaterThanOrEqual(added.added ? added.reminder.dueAt : 0);

    // Later passes fire nothing more: the row is the record, so a reminder is said once.
    await h.clock.advance(60 * MINUTE);
    expect(h.announced).toHaveLength(1);
    expect(await h.notifier.list()).toHaveLength(1);

    // The page shows it as the status view shows any notification, and the contact task speaks it
    // as it speaks any row: the owner is there, and it says the words.
    const page = await h.connect();
    await page.until(
      () =>
        ((page.received.filter((message) => message.type === "state").at(-1)?.notifications as
          | Notification[]
          | undefined) ?? []).some((one) => one.id === notification.id),
      "the reminder in the status view",
    );
    h.llm.announceReply("Reminder: call mom.");
    h.tts.script("Reminder: call mom.", [{ bytes: 3200 }]);
    const said = h.attempt(notification.id, 0);
    await advanceUntil(h.clock, () => page.audio.length >= 1, "the reminder's audio");
    await advanceUntil(
      h.clock,
      async () => (await h.row(notification.id))?.status === "acknowledged",
      "the reminder's ack",
    );
    expect(await said).toEqual({ terminal: { status: "completed", result: null } });
    expect(h.tts.texts).toEqual(["Reminder: call mom."]);
    page.close();
  } finally {
    await h.close();
  }
});

test("a restart mid-wait speaks the waiting row once, and sends no second text", async () => {
  const telegram = fakeTelegram();
  const directory = mkdtempSync(join(tmpdir(), "ha-reach-"));
  const path = join(directory, "homeagent.sqlite");
  let taskId = "";
  let waiting = "";
  let retryAt = 0;
  try {
    const before = await setupReach({ telegram, path });
    try {
      taskId = await before.completed();
      waiting = before.announced[0]!.id;
      // A blocking approval is one text at once, and it leaves its own row live (r-c).
      await before.approvalRow(taskId);
      await before.tasks.controller.notify(
        taskId,
        "approval_needed",
        `Task ${taskId} needs your approval: bun deploy.`,
        "req-1",
      );
      await eventually(() => telegram.texts.length === 1, "the approval's text");

      // The owner is away: the completion waits 15 minutes, and the wait is in the row.
      const driven = await before.attempt(waiting, 0);
      expect(driven.sleep).toEqual({
        until: before.clock.now() + 15 * MINUTE,
        checkpoint: { phase: "attempt", attempt: 1 },
      });
      expect(await before.row(waiting)).toMatchObject({
        status: "pending",
        attemptCount: 1,
        nextRetryAt: before.clock.now() + 15 * MINUTE,
      });
      expect(before.tts.texts).toEqual([]);
      retryAt = before.clock.now() + 15 * MINUTE;
    } finally {
      await before.close();
    }

    // The restart: a new loop on the same file, its clock already past the deadline, the owner back.
    const after = await setupReach({ telegram, path, at: new Date(retryAt).toISOString() });
    const page = await after.connect();
    try {
      const retry = after.attempt(waiting, 1);
      await advanceUntil(after.clock, () => after.llm.announcements.length === 1, "the row spoken once");
      await advanceUntil(
        after.clock,
        async () => (await after.row(waiting))?.status === "acknowledged",
        "the row's ack",
      );
      expect(await retry).toEqual({ terminal: { status: "completed", result: null } });
      const rows = await after.notifier.list();
      expect(rows.filter((row) => row.taskId === taskId && row.kind === "completed")).toHaveLength(1);
      // The spoken message is the row's own text: the result alone, no uuid (s-done-1, s-done-2).
      expect(after.tts.texts.join(" ")).toBe("checks pass.");
      // No second text: the approval's one text and the completion's away text (s-tg-8), once each.
      expect(telegram.texts.filter((text) => text.includes("needs your approval"))).toHaveLength(1);
      expect(telegram.texts).toHaveLength(2);
    } finally {
      page.close();
      await after.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the night queue holds a completion until 8:00, while a blocking approval is texted at once", async () => {
  const telegram = fakeTelegram();
  const h = await setupReach({ at: NIGHT, telegram });
  try {
    const taskId = await h.completed();
    const row = h.announced[0]!;
    expect(await h.row(row.id)).toMatchObject({ status: "queued_quiet" });

    // Nothing is spoken at 23:30: the contact waits for 8:00 and stores that deadline.
    const night = await h.attempt(row.id, 0);
    expect(night.sleep?.until).toBe(Date.parse(MORNING));
    expect(night.sleep?.checkpoint).toEqual({ phase: "attempt", attempt: 0 });
    expect(h.tts.texts).toEqual([]);

    // A blocking approval is not held back: pending at once, and on the phone at once.
    const prompt = `Task ${taskId} needs your approval: bun deploy.`;
    await h.approvalRow(taskId);
    await h.tasks.controller.notify(taskId, "approval_needed", prompt, "req-1");
    const approval = h.announced.at(-1)!;
    expect(approval.id).not.toBe(row.id);
    expect(await h.row(approval.id)).toMatchObject({ status: "pending" });
    await eventually(() => telegram.texts.length === 1, "the approval's text");
    expect(telegram.texts[0]).toContain(taskId);
    expect(telegram.texts[0]).toContain(prompt);

    // It is attempted at night too — a blocking approval is never held back — and the 15-minute
    // gap of a failed attempt is not pushed to 8:00 either: only the words are, and it has none.
    const approvalNight = await h.attempt(approval.id, 0);
    expect(approvalNight.sleep?.until).toBe(h.clock.now() + 15 * MINUTE);
    expect(h.tts.texts).toEqual([]);

    // 8:00: the owner is back, and the completion the queue held is spoken once.
    await h.clock.advance(Date.parse(MORNING) - h.clock.now());
    const page = await h.connect();
    h.llm.announceReply("The task finished.");
    h.tts.script("The task finished.", [{ bytes: 3200 }]);
    const morning = h.attempt(row.id, 0);
    await advanceUntil(h.clock, () => page.audio.length >= 1, "the queue's announcement");
    await advanceUntil(
      h.clock,
      async () => (await h.row(row.id))?.status === "acknowledged",
      "the queue's ack",
    );
    expect(await morning).toEqual({ terminal: { status: "completed", result: null } });
    expect(h.tts.texts.filter((text) => text === "The task finished.")).toHaveLength(1);
    expect(telegram.texts).toHaveLength(1);
  } finally {
    await h.close();
  }
});
