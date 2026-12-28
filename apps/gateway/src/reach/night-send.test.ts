// The night rule of s-quiet-1 and s-night-2: the owner starts a task on Telegram at 23:00 and it
// fails at 01:00 — two hours old, far past the half-hour window. The failed row is `queued_quiet`,
// but it goes to the phone at once because the owner started it, and so does its cap approval: one
// text each, never spoken, and the 8:00 release is unchanged. Caller: `bun test`. The database is
// in memory and the Telegram channel is a fake; no network is reached.

import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { openDb } from "../db/open";
import { taskTitle } from "../agent/task-model";
import type { Notification } from "../types";
import { createContactTask, type ContactCheckpoint } from "./contact";
import { createEscalation } from "../channels/telegram/telegram-escalate";
import { createNotifier } from "./notify";
import { nightFacts } from "./night-send";
import type { PresenceReading } from "./presence";
import { sendsAtNight, type QuietHours } from "./quiet";
import type { TelegramResult } from "../channels/telegram/telegram";

const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
/** 23:00 EST, when the owner started the task on Telegram. */
const ASKED = Date.parse("2026-11-06T04:00:00Z");
/** 01:00 EST the next morning: two hours after the start, deep in the night. */
const ONE = Date.parse("2026-11-06T06:00:00Z");
/** 08:00 EST the next morning: the end of the quiet hours. */
const MORNING = Date.parse("2026-11-06T13:00:00Z");

const reading = (present: boolean): PresenceReading => ({
  pageVisible: present,
  audioRunning: present,
  macIdleSeconds: present ? 0 : 3600,
  recentSpeech: present,
  present,
  speaking: false,
});

/** What one contact phase committed and what it slept until. */
type Run = {
  terminal?: { status: string; result: null };
  sleep?: { until: number; checkpoint: ContactCheckpoint };
};

/** The fake runtime of `contact.test.ts`: the phase's `commit` and `sleepUntil`, nothing else. */
const fakeRuntime = (run: Run) =>
  ({
    commit: async (change: () => unknown) => {
      const state = (await change()) as { status: string; outcome: { status: string; result: null } };
      if (state.status === "terminal") run.terminal = state.outcome;
    },
    sleepUntil: async (until: number, checkpoint: ContactCheckpoint) => {
      run.sleep = { until, checkpoint };
    },
  }) as unknown as Parameters<
    ReturnType<typeof createContactTask>["definition"]["phases"]["attempt"]
  >[1];

test("a task started on Telegram at 23:00 reports its failure and cap approval at 01:00, stays queued, and is released at 08:00", async () => {
  const db = await openDb(":memory:");
  try {
    let at = ONE;
    const notifier = createNotifier({ database: db.database, now: () => at, quiet: QUIET });
    const sent: string[] = [];
    const escalation = createEscalation({
      notifier,
      telegram: {
        send: async (text): Promise<TelegramResult> => {
          sent.push(text);
          return { ok: true, messageIds: [1] };
        },
        sendFile: async (): Promise<TelegramResult> => ({ ok: false, reason: "unused" }),
      },
      requests: { requests: async () => [] },
      title: (taskId) => taskTitle(db.database, taskId),
      now: () => at,
      language: () => "en",
    });
    // The task the owner started on Telegram at 23:00; it is two hours old when it reports.
    await db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, started_via, created_at)
         VALUES ('t-1', 'demo', 'k-1', 'check the CLI', '[]', '[]', 'failed', 'telegram', ?)`,
      ASKED,
    );
    // Its failure, at 01:00: at night the row waits for the morning.
    const row = await notifier.enqueue({
      id: "n-1",
      taskId: "t-1",
      revision: 1,
      kind: "failed",
      priority: 1,
      text: "the task failed",
    });
    expect(await notifier.get(row.id)).toMatchObject({ status: "queued_quiet" });

    // The night rule: the owner started this task themselves, so the result goes to the phone at
    // once however old it is.
    const facts = await nightFacts(
      { database: db.database, presence: { lastOwnerInputAt: () => undefined } },
      row,
    );
    expect(facts).toMatchObject({ kind: "failed", startedVia: "telegram" });
    expect(sendsAtNight(ONE, QUIET, facts)).toBe(true);
    await escalation.sendText(row);

    // Exactly one text, and the row stays in the night queue.
    expect(sent).toEqual(["t-1: the task failed"]);
    expect(await notifier.get(row.id)).toMatchObject({ status: "queued_quiet", telegramSentAt: ONE });

    // A second send sends nothing: the row is the record.
    await escalation.sendText(row);
    expect(sent).toHaveLength(1);

    // The cap approval of the same task goes out at once too, as every approval does at night.
    const approval = await notifier.enqueue({
      id: "n-2",
      taskId: "t-1",
      revision: 1,
      kind: "approval_needed",
      priority: 1,
      requestId: "req-1",
      text: "the task ran for an hour: keep going?",
    });
    expect(await notifier.get(approval.id)).toMatchObject({ status: "pending" });
    await escalation.escalateApproval(approval);
    expect(sent).toEqual([
      "t-1: the task failed",
      "t-1: the task ran for an hour: keep going?\nAnswer with the buttons below, or by voice when you are back.",
    ]);

    // The contact task waits for the morning and sends no text of its own.
    const spoken: Notification[][] = [];
    const contact = createContactTask({
      notifier,
      presence: { reading: () => reading(false) },
      scheduler: {
        requestAnnouncement: async (batch) => {
          spoken.push(batch);
          return "acknowledged";
        },
      },
      now: () => at,
      quiet: QUIET,
      onExhausted: (notification) => escalation.onExhausted(notification),
      sendText: (notification) => escalation.sendText(notification),
    });
    const phases = contact.definition.phases;
    const run: Run = {};
    await phases.attempt(
      {
        input: { notificationId: row.id },
        state: { status: "running", checkpoint: { phase: "attempt", attempt: 0 } },
      } as unknown as Parameters<typeof phases.attempt>[0],
      fakeRuntime(run),
      BACKGROUND_CONTEXT as Context,
    );
    expect(run.sleep?.until).toBe(MORNING);
    expect(sent).toHaveLength(2);

    // The 08:00 release is unchanged: the row comes back and is spoken then.
    at = MORNING;
    const released = await notifier.releaseQuiet(MORNING);
    expect(released.map((each) => each.id)).toEqual([row.id]);
    expect(sent).toHaveLength(2);
  } finally {
    await db.close();
  }
});

test("a scheduler-started task waits for the morning, and a reminder never goes out", async () => {
  const db = await openDb(":memory:");
  try {
    const notifier = createNotifier({ database: db.database, now: () => ONE, quiet: QUIET });
    await db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, started_via, created_at)
         VALUES ('t-1', 'demo', 'k-1', 'check the CLI', '[]', '[]', 'failed', 'scheduler', ?)`,
      ASKED,
    );
    const row = await notifier.enqueue({
      id: "n-1",
      taskId: "t-1",
      revision: 1,
      kind: "failed",
      priority: 1,
      text: "the task failed",
    });
    const facts = await nightFacts(
      { database: db.database, presence: { lastOwnerInputAt: () => undefined } },
      row,
    );
    expect(facts).toMatchObject({ startedVia: "scheduler" });
    expect(sendsAtNight(ONE, QUIET, facts)).toBe(false);

    // The owner's own message a moment ago is what sends a host-started result at once.
    const asked = await nightFacts(
      { database: db.database, presence: { lastOwnerInputAt: () => ONE - 5 * 60 * 1000 } },
      row,
    );
    expect(sendsAtNight(ONE, QUIET, asked)).toBe(true);

    // A reminder is never sent at night, whatever the facts say.
    const reminder = await notifier.enqueue({
      id: "n-2",
      taskId: "reminder:r-1",
      revision: 1,
      kind: "reminder",
      priority: 1,
      text: "Reminder: call mom",
    });
    const reminderFacts = await nightFacts(
      { database: db.database, presence: { lastOwnerInputAt: () => ONE } },
      reminder,
    );
    expect(sendsAtNight(ONE, QUIET, reminderFacts)).toBe(false);
  } finally {
    await db.close();
  }
});
