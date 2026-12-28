// The stop card's buttons (s-prog-3): a task the host stopped (agent/stop-card.ts) keeps its session
// in `needs_attention`, and its Telegram text carries two buttons. "Give up" is `st:g:<id>:<revision>`:
// the ordinary cancel (the `tk:c:` the /tasks list uses, only distinguishable here because the stop
// card owns its own tag), which ends a parked task at once. "Continue" is `st:<id>:<revision>`: it
// sets `resume_at` to now, and the quota job (ops/host-jobs.ts) resumes the stored session, with the
// host's stop sentence as part of the first prompt. A tap that decides the card dismisses it —
// deleted, with the old keyboard-clearing edit as the fallback (s-card-1) — and so does a tap
// refused as expired (s-card-3): the task moved on, so the buttons are dead.
// Callers: channels/telegram/telegram-escalate.ts (the keyboard) and channels/telegram/telegram-channel.ts (the `st:` route).

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Lang } from "../../voice/host-lines";
import { STOP_LINES } from "../../agent/stop-lines";
import type { TaskController } from "../../agent/tools";
import { dismissCard } from "./telegram-dismiss-card";
import type { createTelegramApi } from "./telegram-api";
import type { TgCallback } from "./telegram-poll";

/** Telegram's own `callback_data` limit, in UTF-8 bytes. */
const CALLBACK_LIMIT_BYTES = 64;

const fits = (data: string): boolean => new TextEncoder().encode(data).length <= CALLBACK_LIMIT_BYTES;

/** `st:<taskId>:<revision>`; undefined when it does not fit. */
export const stopCallback = (taskId: string, revision: number): string | undefined => {
  const data = `st:${taskId}:${revision}`;
  return fits(data) ? data : undefined;
};

/** `st:g:<taskId>:<revision>`, the give-up the stop card carries; undefined when it does not fit. */
export const giveUpCallback = (taskId: string, revision: number): string | undefined => {
  const data = `st:g:${taskId}:${revision}`;
  return fits(data) ? data : undefined;
};

/** [continue] and [give up] for a stopped task; undefined when either id does not fit. */
export function stopKeyboard(taskId: string, revision: number, language: Lang): object | undefined {
  const continued = stopCallback(taskId, revision);
  const gaveUp = giveUpCallback(taskId, revision);
  if (continued === undefined || gaveUp === undefined) return undefined;
  const lines = STOP_LINES[language];
  return {
    inline_keyboard: [[
      { text: lines.continueButton, callback_data: continued },
      { text: lines.giveUpButton, callback_data: gaveUp },
    ]],
  };
}

/** Whether a failed notice at this revision is the card of a task parked with a stop sentence. */
export const isStopped = async (database: SqliteDatabase, taskId: string, revision: number): Promise<boolean> =>
  (await database.get(
    `SELECT 1 FROM ha_tasks
      WHERE id = ? AND revision = ? AND state = 'needs_attention' AND session_id IS NOT NULL AND stop_note IS NOT NULL`,
    taskId,
    revision,
  )) !== undefined;

export function createStopButtons(deps: {
  api: Pick<ReturnType<typeof createTelegramApi>, "call">;
  database: SqliteDatabase;
  /** Give up is the ordinary cancel (s-card-1), against the revision the card's buttons carry. */
  controller: Pick<TaskController, "cancel">;
  now(): number;
  language(): Lang;
}) {
  return {
    async onCallback(cb: TgCallback): Promise<void> {
      const parts = cb.data.split(":");
      const giveUp = parts[1] === "g";
      const revision = parts.at(-1)!;
      const taskId = parts.slice(giveUp ? 2 : 1, -1).join(":");
      const lines = STOP_LINES[deps.language()];
      const answer = (text: string) => deps.api.call("answerCallbackQuery", { callback_query_id: cb.id, text });
      // The card leaves the chat, decided or refused: deleted, with the keyboard-clearing edit as
      // the fallback (s-card-1, s-card-3).
      const dismiss = () => dismissCard(deps.api, cb, () => deps.api.call("editMessageReplyMarkup", {
        chat_id: cb.chatId,
        message_id: cb.messageId,
        reply_markup: { inline_keyboard: [] },
      }));
      if (!/^\d+$/.test(revision) || taskId === "" || !(await isStopped(deps.database, taskId, Number(revision)))) {
        await answer(lines.expired);
        await dismiss();
        return;
      }
      if (giveUp) {
        const result = await deps.controller.cancel(taskId, "owner gave up on the stop card", Number(revision));
        if (typeof result !== "string") {
          await answer(lines.expired);
          await dismiss();
          return;
        }
        await answer(lines.gaveUp);
      } else {
        await deps.database.run(
          "UPDATE ha_tasks SET resume_at = ? WHERE id = ? AND revision = ? AND state = 'needs_attention'",
          deps.now(),
          taskId,
          Number(revision),
        );
        await answer(lines.continuing);
      }
      // The card is decided: it leaves the chat, and the old keyboard-clearing edit runs only
      // when Telegram refuses the delete.
      await dismiss();
    },
  };
}
