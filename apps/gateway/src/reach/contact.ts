// Reaching the owner is its own durable task (architecture 9): one `ha.contact` task per
// notification row, which speaks it, waits out the quiet hours, retries at 15 min / 30 min / 1 h
// and gives up for good when the owner is never there. The row itself is the durable record
// (`reach/notify.ts`); this task is what speaks it.
//
// Facts the shape follows (probes/durable/FINDINGS.md): a phase reruns from its top after a kill
// and `resume()`, so every attempt reads the row first and does nothing when the row is no longer
// live; `runtime.sleepUntil()` stores the sleep and the phase returns right after it, so the wait
// survives a restart; `runtime.commit()` is the only way a phase records progress.
//
// Caller: `main.ts` (the real path) starts one contact per notification row; r-c adds the
// Telegram escalation to `onExhausted`; s-tg-8 sends the row as text as soon as an attempt finds
// the owner away.

import type { Context } from "@earendil-works/chord/context";
import { defineTask } from "@earendil-works/pi-durable";
import type { TaskId, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Notification } from "../types";
import type { Notifier } from "./notify";
import type { PresenceReading } from "./presence";
import { quietEnd, type QuietHours } from "./quiet";

/** The retry gaps of architecture 9: 15 minutes, 30 minutes, 1 hour. */
const DEFAULT_GAPS_MS = [15, 30, 60].map((minutes) => minutes * 60 * 1000);

/** The kind that is never held back at night: it blocks a task (architecture 9). */
const APPROVAL: Notification["kind"] = "approval_needed";

/** A question is answered on the phone: its card went at once, so the voice never speaks it at night (s-ask-3). */
const QUESTION: Notification["kind"] = "question";

/** The kinds that block a task and reach the phone at once: an approval and a question. */
const BLOCKING: readonly Notification["kind"][] = [APPROVAL, QUESTION];

export type ContactDeps = {
  /** The durable rows; this task reads and writes them, and owns no state of its own. */
  notifier: Notifier;
  /** Whether the owner is there, and whether they are speaking right now. */
  presence: { reading(): PresenceReading };
  /** The voice channel: one batch in, `acknowledged` or `returned_pending` out. */
  scheduler: {
    /**
     * `onAckWindow` is called with the batch ids when the ack window opens (i51): the rows are
     * waiting for the owner's ack from that moment on.
     */
    requestAnnouncement(
      batch: Notification[],
      onAckWindow?: (ids: string[]) => void,
    ): Promise<"acknowledged" | "returned_pending">;
  };
  /** Epoch milliseconds; a test pins the clock it advances. */
  now(): number;
  /** `config.quietHours`: nothing is spoken inside the window. */
  quiet: QuietHours;
  /** The gaps between the attempts, in milliseconds; the default is 15 min / 30 min / 1 h. */
  gaps?: number[];
  /** The retries are used up: the contact failed for good (r-c says it out loud, and escalates). */
  onExhausted?(notification: Notification): Promise<void>;
  /** One text for a row the voice cannot speak; `true` means it went out (r-c's `escalation.sendText`). */
  sendText?(notification: Notification): Promise<boolean>;
  /** One diagnostic line by name (a write to the row that failed). */
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

/** The durable checkpoint of the contact: the attempt this phase is one of. */
export type ContactCheckpoint = { phase: "attempt"; attempt: number };

export type ContactTask = ReturnType<typeof createContactTask>;

/**
 * The row is still worth speaking: pending, or held by the night queue.
 *
 * Within one process an attempt always moves a speaking row on, so a row that is still `speaking`
 * or `waiting_ack` at the top of a phase was left there by a kill: it is spoken again (i50).
 */
const LIVE = ["pending", "queued_quiet", "speaking", "waiting_ack"];

/**
 * The `ha.contact` task: one phase per attempt. The phase reads the row, decides, and either ends
 * the task or sleeps until the next attempt; the wait is a durable sleep, so a restart does not
 * lose it.
 */
export function createContactTask(deps: ContactDeps) {
  const gaps = deps.gaps ?? DEFAULT_GAPS_MS;

  return defineTask<{ notificationId: string }, ContactCheckpoint, null>({
    name: "ha.contact",
    version: 1,
    initial: () => ({ phase: "attempt", attempt: 0 }),
    phases: {
      attempt: async (task, runtime, ctx) => {
        const attempt = task.state.checkpoint.attempt;
        const at = deps.now();
        // An approval past its deadline is not worth saying any more.
        await deps.notifier.expireDue(at);

        const row = await deps.notifier.get(task.input.notificationId);
        // The row is gone, or it is spoken, merged, expired or escalated: nothing is left to say.
        if (row === undefined || !LIVE.includes(row.status)) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            ctx,
          );
          return;
        }

        // The night queue: nothing is spoken, and the gaps begin when the window ends. A blocking
        // approval is never held back; a question waits for the morning, because its card went
        // to the phone at once and the voice has nothing to add there.
        const endOfQuiet = row.kind === APPROVAL ? undefined : quietEnd(at, deps.quiet);
        if (endOfQuiet !== undefined) {
          await deps.notifier.scheduleRetry(row.id, endOfQuiet, row.initiator ?? "quiet_queue");
          await runtime.sleepUntil(endOfQuiet, { phase: "attempt", attempt }, ctx);
          return;
        }

        // A row the night queue held is released now and spoken; its contact came from the queue.
        const held = row.status === "queued_quiet";
        if (held) await deps.notifier.releaseQuiet(at);
        if (row.initiator === undefined) {
          await deps.notifier.scheduleRetry(row.id, null, held ? "quiet_queue" : "scheduler");
        }

        const reading = deps.presence.reading();
        if (!reading.present) {
          // The owner asked for Telegram to be a full channel (2026-11-05, T2 default): a text on the
          // phone now beats a voice retry an hour later. The quiet branch above returned already, so
          // nothing but an approval is sent at night, and an approval went out at creation
          // (`escalateApproval`), which makes this call return true without sending a second text.
          // The row stays live (`markTextSent`): the attempt is used up, the gaps go on, and the next
          // attempt with the owner back speaks it (architecture 5: accepted is not delivered).
          await deps.sendText?.(row);
          await deps.notifier.returnPending([row.id]);
        } else {
          await deps.notifier.markSpeaking([row.id]);
          const said = await deps.scheduler.requestAnnouncement([row], (ids) => {
            // The ack window is open: the row waits for the owner's ack (i51).
            void deps.notifier.markWaitingAck(ids).catch((error) =>
              deps.onStage?.("waiting_ack_failed", { message: String(error) }),
            );
          });
          if (said === "acknowledged") {
            await deps.notifier.acknowledge(row.id);
            await runtime.commit(
              () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
              ctx,
            );
            return;
          }
          // Interrupted, cut off, or never played: the row waits for the next attempt.
          await deps.notifier.returnPending([row.id]);
        }

        // The attempt failed: the next gap, or the contact is over.
        if (attempt < gaps.length) {
          const due = deps.now() + gaps[attempt];
          // A gap that lands inside the night starts after it: nothing is spoken at night. A
          // blocking row keeps its gap: the wait at the top of the next attempt holds it.
          const afterQuiet = BLOCKING.includes(row.kind) ? due : (quietEnd(due, deps.quiet) ?? due);
          await deps.notifier.scheduleRetry(row.id, afterQuiet, "proactive_timer");
          await runtime.sleepUntil(afterQuiet, { phase: "attempt", attempt: attempt + 1 }, ctx);
          return;
        }
        await deps.onExhausted?.(row);
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
          ctx,
        );
      },
    },
    abort: (_task, runtime, ctx) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
}

export type ContactStartDeps = {
  /** The one definition the registry holds next to `ha.exec`. */
  contactTask: ContactTask;
  /** The context the background task is created on. */
  context: Context;
};

/**
 * One contact task per notification: the task that speaks the row, retries it and gives up on it.
 * A row that merged into a newer one is `merged`, so its own contact ends at its next phase.
 */
export function startContact(
  deps: ContactStartDeps,
  api: Pick<ToolExecutionApi, "createTask">,
  notificationId: string,
): Promise<TaskId> {
  return api.createTask(
    deps.contactTask,
    { notificationId },
    { ownership: { kind: "conversation" }, background: true },
    deps.context,
  );
}
