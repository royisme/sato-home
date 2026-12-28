// Escalation (`channels/telegram/telegram-escalate.ts`, architecture 9 and 8): one text per row,
// at once for an approval and after the retries for a completion; nothing at all without a
// configured bot. Caller: `bun test`. The database is in memory, the Telegram channel and the
// voice are fakes; no network is reached.

import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { openDb, type OpenedDb } from "../../db/open";
import type { PendingRequest } from "../../agent/tools";
import { taskTitle } from "../../agent/task-model";
import type { Notification } from "../../types";
import { FIXED_LINES } from "../../voice/fixed-lines";
import type { Lang } from "../../voice/host-lines";
import { createContactTask, type ContactCheckpoint } from "../../reach/contact";
import { createEscalation, type Escalation } from "./telegram-escalate";
import { createNotifier, type NewNotification } from "../../reach/notify";
import type { PresenceReading } from "../../reach/presence";
import type { TelegramResult } from "./telegram";
import { approvalKeyboard } from "./telegram-approval";
import { stopKeyboard } from "./telegram-stop";

const QUIET = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const MINUTE = 60 * 1000;

/** 14:00 EST, outside quiet hours. */
const AFTERNOON = Date.parse("2026-11-05T18:00:00Z");

const reading = (present: boolean): PresenceReading => ({
  pageVisible: present,
  audioRunning: present,
  macIdleSeconds: present ? 0 : 3600,
  recentSpeech: present,
  present,
  speaking: false,
});

type Stage = { stage: string; fields?: Record<string, unknown> };

const setup = async (
  options: {
    telegram?: "ok" | "fail" | "none";
    db?: OpenedDb;
    stopped?: boolean;
    /** The coordinator's hand-off (k-self-1); the calls are counted by the rig. */
    handOff?(notification: Notification): Promise<boolean>;
  } = {},
) => {
  const owned = options.db === undefined ? await openDb(":memory:") : undefined;
  const db = options.db ?? owned!;
  let at = AFTERNOON;
  const mode = options.telegram ?? "ok";
  const notifier = createNotifier({ database: db.database, now: () => at, quiet: QUIET });
  const sent: string[] = [];
  const markups: (object | undefined)[] = [];
  const stages: Stage[] = [];
  let language: Lang = "en";
  /** The pending requests the controller would list: an approval's buttons come from here (s-tg-3). */
  const pendingRequests: PendingRequest[] = [];
  /** Every row the hand-off was asked for (k-self-1). */
  const handOffCalls: Notification[] = [];
  const telegram =
    mode === "none"
      ? undefined
      : {
          send: async (text: string, options?: { replyMarkup?: object }): Promise<TelegramResult> => {
            sent.push(text);
            markups.push(options?.replyMarkup);
            return mode === "ok"
              ? { ok: true, messageIds: [1] }
              : { ok: false, reason: "HTTP 500: unavailable" };
          },
          sendFile: async (): Promise<TelegramResult> => ({ ok: false, reason: "unused" }),
        };
  const escalation = createEscalation({
    notifier,
    telegram,
    requests: { requests: async () => pendingRequests },
    stopped: async () => options.stopped ?? false,
    // The task's own name, as `run.ts` reads it: the title, `null` for a task without one.
    title: (taskId) => taskTitle(db.database, taskId),
    now: () => at,
    language: () => language,
    ...(options.handOff === undefined
      ? {}
      : {
          handOff: (notification: Notification) => {
            handOffCalls.push(notification);
            return options.handOff!(notification);
          },
        }),
    onStage: (stage, fields) => stages.push({ stage, ...(fields === undefined ? {} : { fields }) }),
  });
  let next = 0;
  const enqueue = (over: Partial<NewNotification> = {}) => {
    next += 1;
    const kind = over.kind ?? "completed";
    return notifier.enqueue({
      id: `n-${next}`,
      taskId: "t-1",
      revision: 1,
      kind,
      priority: kind === "completed" ? 2 : 1,
      text: kind === "completed" ? "the checks passed" : "allow Bash?",
      ...over,
    });
  };
  return {
    db,
    notifier,
    escalation,
    sent,
    markups,
    pendingRequests,
    handOffCalls,
    stages,
    enqueue,
    setAt(ms: number) {
      at = ms;
    },
    setLang(value: Lang) {
      language = value;
    },
    get language(): Lang {
      return language;
    },
    row: (id: string) => notifier.get(id),
    async close() {
      if (owned !== undefined) await owned.close();
    },
  };
};

/** A fresh escalation over the same database: what a restarted process looks like. */
const restarted = async (db: OpenedDb, sent: string[]): Promise<Escalation> => {
  const at = AFTERNOON;
  const notifier = createNotifier({ database: db.database, now: () => at, quiet: QUIET });
  return createEscalation({
    notifier,
    telegram: {
      send: async (text) => {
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
};

test("an approval goes out at once, and neither a second call nor a restart sends it again", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue({ kind: "approval_needed", requestId: "req-1" });
    await s.escalation.escalateApproval(made);

    expect(s.sent).toEqual([`t-1: allow Bash?\n${FIXED_LINES.en.approvalNote}`]);
    // The text went out, but the row is still live: a present owner must hear the approval.
    expect(await s.row(made.id)).toMatchObject({
      status: "pending",
      telegramSentAt: AFTERNOON,
      saidMissed: false,
    });

    // The same escalation, called again, and one from a restarted process: the row is the record.
    await s.escalation.escalateApproval(made);
    const afterRestart = await restarted(s.db, s.sent);
    await afterRestart.escalateApproval(made);
    expect(s.sent).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test("an approval row is sent with the buttons of its pending request, and the note says to use them", async () => {
  const s = await setup();
  try {
    const row: PendingRequest = {
      requestId: "req-1",
      taskId: "t-1",
      prompt: "allow Bash?",
      summary: "Bash",
      revision: 3,
      digest: "0123456789abcdef".repeat(4),
      risk: "normal",
    };
    s.pendingRequests.push(row);
    const made = await s.enqueue({ kind: "approval_needed", requestId: "req-1" });
    await s.escalation.escalateApproval(made);

    // The text's note names the buttons, and the keyboard is the request's own row of them.
    expect(s.sent).toEqual([`t-1: allow Bash?\n${FIXED_LINES.en.approvalNote}`]);
    expect(s.markups).toEqual([approvalKeyboard(row, s.language)]);
    expect(await s.row(made.id)).toMatchObject({ status: "pending", telegramSentAt: AFTERNOON });
  } finally {
    await s.close();
  }
});

test("a failed row of a stopped task is sent with [continue] and [give up] (s-prog-3)", async () => {
  const s = await setup({ stopped: true });
  try {
    const made = await s.enqueue({ kind: "failed", text: "stopped" });
    await s.escalation.onExhausted(made);
    expect(s.markups).toEqual([stopKeyboard("t-1", 1, "en")]);
    expect(JSON.stringify(s.markups[0])).toContain("st:t-1:1");
    expect(JSON.stringify(s.markups[0])).toContain("st:g:t-1:1");
  } finally {
    await s.close();
  }
});

test("a failed row of a task that is not parked on a stop has no buttons", async () => {
  const s = await setup();
  try {
    await s.escalation.onExhausted(await s.enqueue({ kind: "failed", text: "boom" }));
    expect(s.markups).toEqual([undefined]);
  } finally {
    await s.close();
  }
});

test("a done row is sent with no reply markup", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();
    await s.escalation.onExhausted(made);

    expect(s.sent).toEqual(["t-1: the checks passed"]);
    expect(s.markups).toEqual([undefined]);
  } finally {
    await s.close();
  }
});

test("the phone's prefix is the task's title, never its uuid (s-done-1)", async () => {
  const s = await setup();
  try {
    const taskId = "9b44470e-1111-4222-8333-444444444444";
    await s.db.database.run(
      `INSERT INTO ha_tasks (id, title, project, request_key, objective, constraints, acceptance, state, created_at)
         VALUES (?, '修复登录', 'demo', 'k-1', 'fix the login', '[]', '[]', 'completed', ?)`,
      taskId,
      AFTERNOON,
    );
    const made = await s.enqueue({ taskId });
    await s.escalation.onExhausted(made);

    expect(s.sent).toEqual(["修复登录: the checks passed"]);
    expect(s.sent[0]).not.toContain(taskId);
  } finally {
    await s.close();
  }
});

test("a task whose title is empty is prefixed with the first 8 characters of its id", async () => {
  const s = await setup();
  try {
    const taskId = "9b44470e-1111-4222-8333-444444444444";
    await s.db.database.run(
      `INSERT INTO ha_tasks (id, title, project, request_key, objective, constraints, acceptance, state, created_at)
         VALUES (?, ?, 'demo', 'k-1', 'fix the login', '[]', '[]', 'completed', ?)`,
      taskId,
      "",
      AFTERNOON,
    );
    const made = await s.enqueue({ taskId });
    await s.escalation.onExhausted(made);

    expect(s.sent).toEqual(["9b44470e: the checks passed"]);
    expect(s.sent[0]).not.toContain(taskId);
  } finally {
    await s.close();
  }
});

test("a question gets no second card: its own card went out when it was asked", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue({ kind: "question", requestId: "req-1", text: "Which database?" });
    // Neither the at-once send nor the contact's last attempt sends anything.
    await s.escalation.escalateApproval(made);
    await s.escalation.onExhausted(made);
    await s.escalation.sendText(made);

    expect(s.sent).toEqual([]);
    // The row is untouched: it was never sent, and the owner is never told it did not reach them.
    expect(await s.row(made.id)).toMatchObject({ status: "pending" });
    expect((await s.row(made.id))?.telegramSentAt).toBeUndefined();
  } finally {
    await s.close();
  }
});

test("a completion whose contact gave up goes out as one text", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();
    await s.escalation.onExhausted(made);

    expect(s.sent).toEqual(["t-1: the checks passed"]);
    expect(await s.row(made.id)).toMatchObject({ status: "escalated", telegramSentAt: AFTERNOON });
  } finally {
    await s.close();
  }
});

test("a row the owner acknowledged is never sent", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue({ kind: "approval_needed", requestId: "req-1" });
    await s.notifier.acknowledge(made.id);

    expect(await s.escalation.escalateApproval(made)).toBeUndefined();
    expect(s.sent).toEqual([]);
    expect(await s.row(made.id)).toMatchObject({ status: "acknowledged" });
    expect((await s.row(made.id))?.telegramSentAt).toBeUndefined();
  } finally {
    await s.close();
  }
});

test("a failed send leaves the row unchanged and says why", async () => {
  const s = await setup({ telegram: "fail" });
  try {
    const made = await s.enqueue();
    expect(await s.escalation.sendText(made)).toBe(false);

    expect(s.sent).toEqual(["t-1: the checks passed"]);
    expect(await s.row(made.id)).toMatchObject({ status: "pending" });
    expect((await s.row(made.id))?.telegramSentAt).toBeUndefined();
    expect(s.stages).toEqual([
      { stage: "escalation_failed", fields: { id: made.id, reason: "HTTP 500: unavailable" } },
    ]);
  } finally {
    await s.close();
  }
});

test("without a configured bot every escalation is skipped, and the stage line is said once", async () => {
  const s = await setup({ telegram: "none" });
  try {
    const first = await s.enqueue();
    const second = await s.enqueue({ kind: "approval_needed", requestId: "req-1" });
    await s.escalation.onExhausted(first);
    await s.escalation.escalateApproval(second);

    expect(s.sent).toEqual([]);
    expect(await s.row(first.id)).toMatchObject({ status: "pending" });
    expect(s.stages.filter((stage) => stage.stage === "telegram_not_configured")).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test("an approval text ends with the note of the language at send time", async () => {
  const s = await setup();
  try {
    const english = await s.enqueue({ kind: "approval_needed", requestId: "req-1" });
    await s.escalation.escalateApproval(english);
    expect(s.sent[0]!.endsWith(`\n${FIXED_LINES.en.approvalNote}`)).toBe(true);

    s.setLang("zh");
    const chinese = await s.enqueue({ kind: "approval_needed", requestId: "req-2" });
    await s.escalation.escalateApproval(chinese);
    expect(s.sent[1]!.endsWith(`\n${FIXED_LINES.zh.approvalNote}`)).toBe(true);
  } finally {
    await s.close();
  }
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

// The contact task's retries are used up: the row was never heard, so it goes as one text and
// stays escalated — the phone is the last resort, and the row is the record.
test("an exhausted contact still sends the row to Telegram once and marks it escalated", async () => {
  const s = await setup();
  try {
    const made = await s.enqueue();
    let clock = AFTERNOON;
    // The contact task the real path starts: its texts are the escalation's own.
    const contact = createContactTask({
      notifier: s.notifier,
      presence: { reading: () => reading(false) },
      scheduler: { requestAnnouncement: async () => "acknowledged" },
      now: () => clock,
      quiet: QUIET,
      onExhausted: (notification) => s.escalation.onExhausted(notification),
      sendText: (notification) => s.escalation.sendText(notification),
    });

    const attempt = async (attempt: number): Promise<Run> => {
      const run: Run = {};
      const phases = contact.definition.phases;
      await phases.attempt(
        {
          input: { notificationId: made.id },
          state: { status: "running", checkpoint: { phase: "attempt", attempt } },
        } as unknown as Parameters<typeof phases.attempt>[0],
        fakeRuntime(run),
        BACKGROUND_CONTEXT as Context,
      );
      return run;
    };

    // Nobody is there: the first attempt puts the row on the phone and the row stays live.
    const first = await attempt(0);
    expect(first.sleep?.checkpoint.attempt).toBe(1);
    expect(s.sent).toEqual(["t-1: the checks passed"]);
    expect(await s.row(made.id)).toMatchObject({ status: "pending", telegramSentAt: AFTERNOON });

    // The three remaining attempts spend the gaps and send nothing more.
    clock = AFTERNOON + 15 * MINUTE;
    s.setAt(clock);
    await attempt(1);
    clock = AFTERNOON + 45 * MINUTE;
    s.setAt(clock);
    await attempt(2);
    clock = AFTERNOON + 105 * MINUTE;
    s.setAt(clock);
    const last = await attempt(3);
    expect(last.sleep).toBeUndefined();
    expect(last.terminal).toEqual({ status: "completed", result: null });

    // Exhaustion escalates the row without repeating its earlier text.
    expect(s.sent).toHaveLength(1);
    expect(await s.row(made.id)).toMatchObject({
      status: "escalated",
      attemptCount: 4,
      telegramSentAt: AFTERNOON,
    });
  } finally {
    await s.close();
  }
});

// An approval the announce hook texted at once is still a live row: a present owner hears it by
// voice through the contact task, and the text is never sent a second time.
test("an approval texted at once is still spoken to a present owner", async () => {
  const s = await setup();
  try {
    const approval = await s.enqueue({ kind: "approval_needed", requestId: "req-1" });
    // The announce hook sends the text at once, and the row stays live.
    await s.escalation.escalateApproval(approval);
    expect(await s.row(approval.id)).toMatchObject({
      status: "pending",
      telegramSentAt: AFTERNOON,
    });

    // The contact task the real path starts speaks the row to the owner who is there.
    const spoken: Notification[][] = [];
    const contact = createContactTask({
      notifier: s.notifier,
      presence: { reading: () => reading(true) },
      scheduler: {
        requestAnnouncement: async (batch) => {
          spoken.push(batch);
          return "acknowledged";
        },
      },
      now: () => AFTERNOON,
      quiet: QUIET,
      onExhausted: (notification) => s.escalation.onExhausted(notification),
      sendText: (notification) => s.escalation.sendText(notification),
    });
    const run: Run = {};
    const phases = contact.definition.phases;
    await phases.attempt(
      {
        input: { notificationId: approval.id },
        state: { status: "running", checkpoint: { phase: "attempt", attempt: 0 } },
      } as unknown as Parameters<typeof phases.attempt>[0],
      fakeRuntime(run),
      BACKGROUND_CONTEXT as Context,
    );

    // It was heard by voice and acknowledged; the text was not sent a second time.
    expect(spoken).toHaveLength(1);
    expect(spoken[0]![0]).toMatchObject({ id: approval.id, kind: "approval_needed" });
    expect(await s.row(approval.id)).toMatchObject({ status: "acknowledged" });
    expect(run.terminal).toEqual({ status: "completed", result: null });
    expect(s.sent).toHaveLength(1);
  } finally {
    await s.close();
  }
});

// A row with no buttons is the coordinator's first (k-self-1): handed off, nothing is sent or marked.
test("a completed row with no buttons that is handed off sends nothing and marks nothing", async () => {
  const s = await setup({ handOff: async () => true });
  try {
    const made = await s.enqueue();
    expect(await s.escalation.sendText(made)).toBe(true);
    await s.escalation.onExhausted(made);

    expect(s.sent).toEqual([]);
    expect(s.handOffCalls).toEqual([made, made]);
    expect(await s.row(made.id)).toMatchObject({ status: "pending" });
    expect((await s.row(made.id))?.telegramSentAt).toBeUndefined();
    expect(s.stages).toEqual([]);
  } finally {
    await s.close();
  }
});

// A row the coordinator does not take (k-self-1) keeps the host's own text, as before.
test("a hand-off that returns false keeps the host's own text", async () => {
  const s = await setup({ handOff: async () => false });
  try {
    const made = await s.enqueue();
    expect(await s.escalation.sendText(made)).toBe(true);
    expect(s.sent).toEqual(["t-1: the checks passed"]);
    expect(s.handOffCalls).toEqual([made]);
    expect(await s.row(made.id)).toMatchObject({ status: "pending", telegramSentAt: AFTERNOON });
  } finally {
    await s.close();
  }
});

// Buttons are the host's own ask (k-self-1): an approval and a stopped task's failed card never ask.
test("a row with buttons never asks the hand-off", async () => {
  const s = await setup({ stopped: true, handOff: async () => true });
  try {
    s.pendingRequests.push({
      requestId: "req-1", taskId: "t-1", prompt: "allow Bash?", summary: "Bash", revision: 3,
      digest: "0123456789abcdef".repeat(4), risk: "normal",
    });
    const approval = await s.enqueue({ kind: "approval_needed", requestId: "req-1" });
    await s.escalation.escalateApproval(approval);
    const failed = await s.enqueue({ kind: "failed", text: "stopped" });
    await s.escalation.onExhausted(failed);

    expect(s.handOffCalls).toEqual([]);
    expect(s.sent).toHaveLength(2);
    expect(s.markups[1]).toEqual(stopKeyboard("t-1", 1, "en"));
  } finally {
    await s.close();
  }
});
