// Escalation (architecture 9): a row goes to the owner's phone once — at once for an approval that
// blocks a task, after the retries for anything else. The row is the only record; a second call
// and a restart both read it and stop. This is Telegram's delivery: every line of it sends one
// notification row as one Telegram text with its card; when a row escalates is `reach/contact.ts`'s
// decision, which reaches this module only through `run.ts` wiring. A row with no buttons is
// offered to `handOff` first (k-self-1): a task result or the owner's reminder becomes a Telegram
// turn of the agent's own, and nothing is sent or marked here.
//
// The text is one-way, and a chat's words are never an approval (architecture 8): an approval's
// text ends by telling the owner how to answer — by its buttons while its request is pending
// (s-tg-3, `telegram-approval.ts`), and by voice when there are none.
//
// Callers: `run.ts` (the announce hook and the contact task's `onExhausted`) and `reach/contact.ts`
// when the voice cap is reached (its `sendText` replaces the speak step).

import type { PendingRequest, TaskController } from "../../agent/tools";
import type { Notification } from "../../types";
import { FIXED_LINES } from "../../voice/fixed-lines";
import type { Lang } from "../../voice/host-lines";
import type { Notifier } from "../../reach/notify";
import type { SendTopic, Telegram } from "./telegram";
import { approvalKeyboard, approvalTelegramText } from "./telegram-approval";
import { stopKeyboard } from "./telegram-stop";
import { approvalEntities } from "./telegram-card-entities";

/** The row's text with the task's own name in front — its title, else the first 8 characters of
 * its id, never the whole uuid the owner never knew (s-done-1) — in the language the owner
 * configured. */
const textOf = async (
  notification: Notification,
  buttons: boolean,
  language: Lang,
  title: (taskId: string) => Promise<string | null>,
): Promise<string> => {
  // A reminder's `taskId` is the synthetic `reminder:<id>`, so only its own text is sent.
  if (notification.kind === "reminder") return notification.text;
  const found = (await title(notification.taskId))?.trim();
  const text = `${found ? found : notification.taskId.slice(0, 8)}: ${notification.text}`;
  if (notification.kind !== "approval_needed") return text;
  // With buttons the note says to use them; without them a text is still not an approval, so the
  // owner is told to answer by voice. One note, both cases (s-i18n-gw).
  return buttons
    ? approvalTelegramText({ taskId: notification.taskId, prompt: notification.text }, language)
    : `${text}\n${FIXED_LINES[language].approvalNote}`;
};

export type EscalationDeps = {
  /** The rows: the status, `telegram_sent_at` and `said_missed` are what keeps this from repeating. */
  notifier: Notifier;
  /** The channel; `undefined` when the owner has not configured it, and every escalation is skipped. */
  telegram: Telegram | undefined;
  /** The pending approvals, as the controller holds them: an approval's buttons are bound to its
   * request row — its revision and digest — and go only on a row whose request is still pending. */
  requests: Pick<TaskController, "requests">;
  /** Epoch milliseconds; a test pins the clock. */
  now(): number;
  /**
   * Whether a failed notice at this revision is a stopped task's card (s-prog-3): the text then
   * carries [continue] and [give up]. Absent: no failed notice has buttons.
   */
  stopped?(taskId: string, revision: number): Promise<boolean>;
  /** The task's own name (`ha_tasks.title`); `null` when it has none. The Telegram prefix is that
   * title — or the first 8 characters of the id — never the uuid the owner never knew (s-done-1). */
  title(taskId: string): Promise<string | null>;
  /** The language of the Telegram text: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  /** The live topic of the task's thread (`topics.ofTask`, k-tgtopic-1): the text goes there. Absent, to main. */
  topic?(taskId: string): Promise<SendTopic | undefined>;
  /**
   * The coordinator's hand-off (`delivery.toPhone`, k-self-1): asked once for a row with no
   * buttons. True means the row is now a Telegram turn's; nothing is sent or marked here. False,
   * or absent, keeps the host's own text.
   */
  handOff?(notification: Notification): Promise<boolean>;
  /** One diagnostic line by name, the channel the rest of `src/reach` uses. */
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export type Escalation = {
  /** An approval that blocks a task: sent at once, when the row is enqueued. Never final. */
  escalateApproval(notification: Notification): Promise<void>;
  /** The contact's retries are used up: the row was never heard, so it goes as text. */
  onExhausted(notification: Notification): Promise<void>;
  /**
   * One text for this row, unless it already went out or the owner acknowledged it; `true` means
   * nothing more has to be sent. A failure leaves the row unchanged and is reported, not retried.
   * `final` is the contact's last attempt: the row is `escalated`. Any other send (an approval at
   * once, the voice cap) keeps the row live, so a present owner still hears it by voice.
   */
  sendText(notification: Notification, options?: { final?: boolean }): Promise<boolean>;
};

export function createEscalation(deps: EscalationDeps): Escalation {
  const { notifier, telegram } = deps;
  let toldNotConfigured = false;

  const noteNotConfigured = () => {
    if (toldNotConfigured) return;
    toldNotConfigured = true;
    deps.onStage?.("telegram_not_configured", { reason: "no token or chat id" });
  };

  /**
   * One send at a time per row. The announce hook fires `escalateApproval` and starts the contact
   * task together, and a task's first phase runs in milliseconds while the phone answers in
   * hundreds, so two senders of one row can both read `telegramSentAt` before either write lands
   * (the owner would get the text twice). A sender that queues behind another re-reads the row
   * once that send is done and sees the mark, exactly as a later, sequential call does.
   */
  const sends = new Map<string, Promise<unknown>>();

  async function deliver(
    notification: Notification,
    options: { final?: boolean },
  ): Promise<boolean> {
    // A question went to the phone as a card when it was asked (s-ask-2): the escalation never
    // sends a second card for it, and there is nothing left to send.
    if (notification.kind === "question") return true;
    if (telegram === undefined) {
      noteNotConfigured();
      return false;
    }
    const row = await notifier.get(notification.id);
    if (row === undefined) return false;
    if (row.status === "acknowledged") return true;
    if (row.telegramSentAt !== undefined) {
      // Exhausting voice retries still escalates a row whose one text already went out.
      if (options.final === true) {
        await notifier.markEscalated(notification.id, row.telegramSentAt);
      }
      return true;
    }

    // An approval row carries the buttons of the request it names while that request is pending
    // (s-tg-3); a request that is gone sends the old voice note, and every other row is plain.
    const request =
      notification.kind === "approval_needed" && notification.requestId !== undefined
        ? (await deps.requests.requests?.())?.find(
            (candidate) => candidate.requestId === notification.requestId,
          )
        : undefined;
    const replyMarkup =
      request !== undefined
        ? approvalKeyboard(request, deps.language())
        : notification.kind === "failed" && (await deps.stopped?.(notification.taskId, notification.revision)) === true
          ? stopKeyboard(notification.taskId, notification.revision, deps.language())
          : undefined;

    // A row with no buttons is the coordinator's first (k-self-1): a task result or the owner's
    // reminder becomes a Telegram turn, and the agent tells it. A row with buttons never asks.
    if (replyMarkup === undefined && await deps.handOff?.(notification) === true) return true;
    // A reminder's `taskId` names no task, so it has no topic.
    const topic = notification.kind === "reminder" ? undefined : await deps.topic?.(notification.taskId);
    const text = await textOf(notification, replyMarkup !== undefined, deps.language(), deps.title);
    // An approval card's prompt is the gate's own text: a long one is collapsed under a bold head (k-tg-cards-1).
    const result = await telegram.send(
      text,
      {
        ...(notification.kind === "approval_needed" ? { entities: approvalEntities(text) } : {}),
        ...(replyMarkup === undefined ? {} : { replyMarkup }),
        ...(notification.kind === "reminder" ? {} : { task: notification.taskId }),
        ...(topic === undefined ? {} : { topic }),
        source: "escalate",
      },
    );
    if (!result.ok) {
      // The row is untouched: a caller may try once more, and this module never loops.
      deps.onStage?.("escalation_failed", { id: notification.id, reason: result.reason });
      return false;
    }
    // Only the contact's last attempt escalates. Any other text keeps the row live, so the
    // contact still speaks it to a present owner.
    if (options.final === true) {
      await notifier.markEscalated(notification.id, deps.now());
      deps.onStage?.("escalated", { id: notification.id, task_id: notification.taskId });
    } else {
      await notifier.markTextSent(notification.id, deps.now());
      deps.onStage?.("text_sent", { id: notification.id, task_id: notification.taskId });
    }
    return true;
  }

  /** Queue behind any send of this row already running; the delivery re-reads the row first. */
  function sendText(notification: Notification, options: { final?: boolean } = {}): Promise<boolean> {
    const previous = sends.get(notification.id) ?? Promise.resolve();
    const mine = previous.then(() => deliver(notification, options));
    const tail = mine.then(
      () => undefined,
      () => undefined,
    );
    sends.set(notification.id, tail);
    void tail.then(() => {
      if (sends.get(notification.id) === tail) sends.delete(notification.id);
    });
    return mine;
  }

  return {
    sendText,
    escalateApproval: async (notification) => {
      await sendText(notification);
    },
    onExhausted: async (notification) => {
      await sendText(notification, { final: true });
    },
  };
}
