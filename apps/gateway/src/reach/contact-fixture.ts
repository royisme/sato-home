// The fixtures of the contact tests (`contact.test.ts`, `contact-task.test.ts`): the quiet hours, the
// clock's landmarks, the owner's presence, the fake runtime that records a phase's commit and sleep,
// and the `setup` that wires a contact task on a database with a fake scheduler.
// Caller: `bun test`. Nothing here reaches a provider; the phase is driven directly.

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { openDb, type OpenedDb } from "../db/open";
import type { Notification } from "../types";
import { createContactTask, type ContactCheckpoint, type ContactDeps } from "./contact";
import { createNotifier, type NewNotification } from "./notify";
import type { PresenceReading } from "./presence";

export const QUIET = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
export const MINUTE = 60 * 1000;

/** 14:00 EST, outside quiet hours. */
export const AFTERNOON = Date.parse("2026-11-05T18:00:00Z");
/** 22:50 EST, ten minutes before the night window. */
export const EVENING = Date.parse("2026-11-06T03:50:00Z");
/** 23:10 EST, ten minutes into quiet hours. */
export const NIGHT = Date.parse("2026-11-06T04:10:00Z");
/** 08:00 EST exactly, the end of the night window. */
export const MORNING = Date.parse("2026-11-06T13:00:00Z");

/** A reading of an owner who is there and not speaking. */
export const present = (): PresenceReading => ({
  pageVisible: true,
  audioRunning: true,
  macIdleSeconds: 0,
  recentSpeech: true,
  present: true,
  speaking: false,
});

/** A reading of an owner who is not there. */
export const absent = (): PresenceReading => ({
  pageVisible: false,
  audioRunning: false,
  macIdleSeconds: 3600,
  recentSpeech: false,
  present: false,
  speaking: false,
});

/** What one phase run committed and what it slept until. */
export type Run = {
  /** The terminal outcome the phase committed, if it ended the task. */
  terminal?: { status: string; result: null };
  /** The sleep the phase stored: when it wakes, and which attempt it is. */
  sleep?: { until: number; checkpoint: ContactCheckpoint };
};

/** The fake runtime: the phase's `commit` and `sleepUntil`, and nothing else. */
const fakeRuntime = (run: Run) =>
  ({
    commit: async (change: (tx: unknown, current: unknown) => unknown) => {
      const state = (await change(undefined, undefined)) as {
        status: string;
        outcome: { status: string; result: null };
      };
      if (state.status === "terminal") run.terminal = state.outcome;
    },
    sleepUntil: async (until: number, checkpoint: ContactCheckpoint) => {
      run.sleep = { until, checkpoint };
    },
  }) as unknown as Parameters<
    ReturnType<typeof createContactTask>["definition"]["phases"]["attempt"]
  >[1];

export const setup = async (options: {
  at?: number;
  presence?: () => PresenceReading;
  db?: OpenedDb;
  /** The Telegram channel is configured; `false` is an owner without a bot (`sendText` is false). */
  telegram?: boolean;
} = {}) => {
  const owned = options.db === undefined ? await openDb(":memory:") : undefined;
  const db = options.db ?? owned!;
  let at = options.at ?? AFTERNOON;
  let next = 0;
  const notifier = createNotifier({ database: db.database, now: () => at, quiet: QUIET });
  const batches: Notification[][] = [];
  const results: ("acknowledged" | "returned_pending")[] = [];
  /** The ids of every ack window the fake scheduler opened (i51). */
  const ackWindows: string[][] = [];
  /** The row's status while the ack window was open. */
  const windowStatus: string[] = [];
  const exhausted: Notification[] = [];
  const texts: Notification[] = [];
  const reading = options.presence ?? present;
  const deps: ContactDeps = {
    notifier,
    presence: { reading },
    scheduler: {
      requestAnnouncement: async (batch, onAckWindow) => {
        batches.push(batch);
        const outcome = results.shift() ?? "acknowledged";
        // A cut-off announcement never reaches the ack window (i51).
        if (outcome === "acknowledged") {
          const ids = batch.map((item) => item.id);
          onAckWindow?.(ids);
          ackWindows.push(ids);
          // The contact marks the row in the background: this read waits for that write.
          windowStatus.push((await notifier.get(batch[0].id))?.status ?? "gone");
        }
        return outcome;
      },
    },
    now: () => at,
    quiet: QUIET,
    onExhausted: async (notification) => {
      exhausted.push(notification);
    },
    sendText: async (notification) => {
      // A question's card went out when it was asked (s-ask-2): the escalation sends no second
      // card for it, and the fixture says so too.
      if (notification.kind === "question") return true;
      // Without a bot there is nothing to send, as `channels/telegram/telegram-escalate.ts` reports it.
      if (options.telegram === false) return false;
      // One text per row, as `channels/telegram/telegram-escalate.ts` does: a row that already went out is not sent again.
      if ((await notifier.get(notification.id))?.telegramSentAt !== undefined) return true;
      texts.push(notification);
      // The text channel keeps the row live, as `channels/telegram/telegram-escalate.ts` does for a non-final send.
      await notifier.markTextSent(notification.id, at);
      return true;
    },
  };
  const task = createContactTask(deps);
  const enqueue = async (over: Partial<NewNotification> = {}) => {
    next += 1;
    const kind = over.kind ?? "completed";
    return notifier.enqueue({
      id: `n-${next}`,
      taskId: "t-1",
      revision: 1,
      kind,
      priority: kind === "completed" ? 2 : 1,
      text: "done",
      ...over,
    });
  };
  /** One phase run: the attempt the checkpoint names. */
  const attempt = async (notificationId: string, attemptAt = 0): Promise<Run> => {
    const run: Run = {};
    const phases = task.definition.phases;
    await phases.attempt(
      {
        input: { notificationId },
        state: { status: "running", checkpoint: { phase: "attempt", attempt: attemptAt } },
      } as unknown as Parameters<typeof phases.attempt>[0],
      fakeRuntime(run),
      BACKGROUND_CONTEXT as Context,
    );
    return run;
  };
  return {
    db,
    notifier,
    enqueue,
    attempt,
    batches,
    results,
    ackWindows,
    windowStatus,
    exhausted,
    texts,
    setAt(ms: number) {
      at = ms;
    },
    async row(id: string) {
      return notifier.get(id);
    },
    async close() {
      if (owned !== undefined) await owned.close();
    },
  };
};
