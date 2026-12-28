// The `/status` controls (k-tg-cards-1): a row of Refresh, Tasks and, while any approval waits,
// Approvals under the `/status` answer, on the `cmd:` callback tag. Refresh edits that answer in
// place with a fresh read; Tasks and Approvals run the `/tasks` and `/approvals` commands in the
// tapped chat or topic. A tap never approves anything (K9): Approvals only re-sends the pending
// cards, whose own buttons are checked against their request rows. Every tap ends in exactly one
// `answerCallbackQuery`.
//
// Callers: `telegram-channel.ts` (the `cmd:` route) and `telegram-commands.ts` (`statusKeyboard`).
// Seams a test replaces: the api (the fake Bot API server), the status read and the command runner.

import type { Conv } from "../../coordinator/journal";
import type { Lang } from "../../voice/host-lines";
import type { SendTopic } from "./telegram";
import type { ApiResult } from "./telegram-api";
import { statusEntities } from "./telegram-card-entities";
import { CARD_UI_LINES } from "./telegram-card-lines";
import { editFormatted } from "./telegram-edit";
import { TASK_LINES } from "./telegram-lines";
import type { TgCallback } from "./telegram-poll";

/** The callback data of each control; the tag `cmd` is this module's route. */
const STATUS = "cmd:status";
const TASKS = "cmd:tasks";
const APPROVALS = "cmd:approvals";

/** The `/status` row: Refresh and Tasks, and Approvals while `pendingApprovals` is above zero. */
export function statusKeyboard(language: Lang, pendingApprovals: number): object {
  const ui = CARD_UI_LINES[language];
  return {
    inline_keyboard: [[
      { text: ui.refresh, callback_data: STATUS },
      { text: ui.tasks, callback_data: TASKS },
      ...(pendingApprovals > 0 ? [{ text: ui.approvals, callback_data: APPROVALS }] : []),
    ]],
  };
}

export type CommandButtonsDeps = {
  api: { call<T>(method: string, params: object): Promise<ApiResult<T>> };
  /** The `/status` text now and its pending count (`commands.status`). */
  status(): Promise<{ text: string; pending: number }>;
  /** One command answered in `at`, threaded on the tapped message (`commands.run`). */
  run(command: "tasks" | "approvals", messageId: number, at: { conv: Conv; topic?: SendTopic }): Promise<void>;
  /** The conversation and topic of the tapped message's topic (main when absent). */
  at(topic: number | undefined): Promise<{ conv: Conv; topic?: SendTopic }>;
  language(): Lang;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export function createCommandButtons(deps: CommandButtonsDeps): { onCallback(cb: TgCallback): Promise<void> } {
  const answerQuery = (id: string, text: string) => deps.api.call("answerCallbackQuery", { callback_query_id: id, text });

  return {
    async onCallback(cb) {
      const language = deps.language();
      if (cb.data === STATUS) {
        const { text, pending } = await deps.status();
        const result = await editFormatted(deps.api, {
          chat_id: cb.chatId, message_id: cb.messageId, text, reply_markup: statusKeyboard(language, pending),
        }, statusEntities(text), deps.onStage);
        if (!result.ok) deps.onStage?.("telegram_status_refresh_failed", { reason: result.reason });
        const ui = CARD_UI_LINES[language];
        await answerQuery(cb.id, !result.ok ? TASK_LINES[language].expired : result.unchanged ? ui.unchanged : ui.updated);
        return;
      }
      if (cb.data === TASKS || cb.data === APPROVALS) {
        // Answered first: the command may send several cards, and the spinner should stop at once.
        await answerQuery(cb.id, "");
        await deps.run(cb.data === TASKS ? "tasks" : "approvals", cb.messageId, await deps.at(cb.topic));
        return;
      }
      await answerQuery(cb.id, TASK_LINES[language].expired);
    },
  };
}
