// The approval buttons (docs/telegram-design.md "Approval over Telegram", s-tg-3): the escalation
// message carries an inline keyboard bound to the pending request — its id, revision and a digest
// prefix in `callback_data`, never a decision as free text — and a tap is answered by re-reading
// the row through the controller, so a request that is gone, outgrown or changed is refused here
// (hermes: the server holds the truth; the button only names it). Every tap ends in exactly one
// `answerCallbackQuery`, and the tapped message is dismissed (deleted) once the tap has decided
// the card, so the card leaves the chat; a delete Telegram refuses falls back to the old edit
// (s-card-1). A tap refused as stale or expired — the row is gone, or the controller says another
// channel decided — answers the same toast and dismisses the dead card the same way (s-card-3):
// its buttons can never decide anything again.
//
// A high-risk request asks twice, as the voice window does: the first allow only arms a 20 s
// confirm; the confirm button answers allow inside that window, and nothing else does.
//
// Callers: `run.ts` wires the poll's `handlers` to this; `channels/telegram/telegram-escalate.ts` builds
// the keyboard and the text the decision's edit rebuilds.

import type { PendingRequest, TaskController } from "../../agent/tools";
import { FIXED_LINES } from "../../voice/fixed-lines";
import type { Lang } from "../../voice/host-lines";
import type { ApiResult, createTelegramApi } from "./telegram-api";
import { dismissCard } from "./telegram-dismiss-card";
import { APPROVAL_LINES } from "./telegram-lines";
import type { TgCallback } from "./telegram-poll";

/** Telegram's own `callback_data` limit, in UTF-8 bytes. */
const CALLBACK_LIMIT_BYTES = 64;

/** The digest prefix that fits a uuid-sized request id (`cap-<uuid>`, a revision and a choice). */
const DIGEST_PREFIX = 12;

/** The digest prefix a longer id falls back to before the buttons are given up on. */
const DIGEST_PREFIX_SHORT = 8;

/** How long a high-risk confirm stays answerable: the same 20 s the spoken window gives. */
const CONFIRM_MS = 20_000;

/** The approval's whole Telegram text, from the fields its request row carries, in one language. */
export const approvalTelegramText = (
  request: { taskId: string; prompt: string },
  language: Lang,
): string => `${request.taskId}: ${request.prompt}\n${FIXED_LINES[language].approvalNote}`;

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

/**
 * `ap:<requestId>:<revision>:<digestPrefix>:<choice>`, within Telegram's 64 bytes: the 12-character
 * digest prefix first, an 8-character one for a longer id, and `undefined` — the message then goes
 * without buttons — when not even that fits.
 */
export function callbackData(
  requestId: string,
  revision: number,
  digest: string,
  choice: "a" | "d" | "c",
): string | undefined {
  const of = (prefix: number): string => `ap:${requestId}:${revision}:${digest.slice(0, prefix)}:${choice}`;
  const full = of(DIGEST_PREFIX);
  if (utf8Bytes(full) <= CALLBACK_LIMIT_BYTES) return full;
  const short = of(DIGEST_PREFIX_SHORT);
  return utf8Bytes(short) <= CALLBACK_LIMIT_BYTES ? short : undefined;
}

/**
 * The form above, split from the right so a request id with a ":" in it still parses; anything
 * else — a wrong tag, a non-hex prefix, a revision that is not a number — is `undefined`.
 */
export function parseCallback(
  data: string,
): { requestId: string; revision: number; prefix: string; choice: "a" | "d" | "c" } | undefined {
  const parts = data.split(":");
  if (parts.length < 5 || parts[0] !== "ap") return undefined;
  const choice = parts.at(-1);
  const prefix = parts.at(-2);
  const revision = parts.at(-3);
  const requestId = parts.slice(1, -3).join(":");
  if (
    (choice !== "a" && choice !== "d" && choice !== "c") ||
    prefix === undefined ||
    !/^[0-9a-f]{1,12}$/.test(prefix) ||
    revision === undefined ||
    !/^\d+$/.test(revision) ||
    requestId === ""
  ) {
    return undefined;
  }
  return { requestId, revision: Number(revision), prefix, choice };
}

/** One row, Allow and Deny; `undefined` when the id leaves no room for a `callback_data`. */
export function approvalKeyboard(request: PendingRequest, language: Lang): object | undefined {
  const lines = APPROVAL_LINES[language];
  const buttons = rowButtons(request, lines.allow, "a", lines.deny, "d");
  return buttons === undefined ? undefined : { inline_keyboard: [buttons] };
}

/** One button row built from `callbackData`, or `undefined` when either side does not fit. */
function rowButtons(
  request: PendingRequest,
  leftText: string,
  leftChoice: "a" | "d" | "c",
  rightText: string,
  rightChoice: "a" | "d" | "c",
): { text: string; callback_data: string }[] | undefined {
  const left = callbackData(request.requestId, request.revision ?? 0, request.digest ?? "", leftChoice);
  const right = callbackData(request.requestId, request.revision ?? 0, request.digest ?? "", rightChoice);
  if (left === undefined || right === undefined) return undefined;
  return [
    { text: leftText, callback_data: left },
    { text: rightText, callback_data: right },
  ];
}

export type TelegramApprovalDeps = {
  api: Pick<ReturnType<typeof createTelegramApi>, "call">;
  controller: Pick<TaskController, "requests" | "answer">;
  /** An answer this module applied: the spoken window on that request closes (s-oral-4). */
  onAnswered(requestId: string): void;
  /** The language of the fixed lines: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  now(): number;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export function createTelegramApproval(deps: TelegramApprovalDeps): {
  onCallback(cb: TgCallback): Promise<void>;
} {
  const { api, controller } = deps;
  /** The armed high-risk confirms: a request id and the moment its 20 s runs out. */
  const confirm = new Map<string, number>();
  /** The request ids a tap is being answered for: a second tap in that window says expired. */
  const answering = new Set<string>();

  const answerQuery = (id: string, text: string): Promise<ApiResult<unknown>> =>
    api.call("answerCallbackQuery", { callback_query_id: id, text });

  /** The text it was sent with, and the keyboard it shows now, if any. */
  const edit = (cb: TgCallback, text: string, replyMarkup?: object): Promise<ApiResult<unknown>> =>
    api.call("editMessageText", {
      chat_id: cb.chatId,
      message_id: cb.messageId,
      text,
      ...(replyMarkup === undefined ? {} : { reply_markup: replyMarkup }),
    });

  /** The stale refusal's dismiss: the row is gone, so the fallback cannot rebuild the card's text —
   * it only strips the buttons, and no dead button stays when Telegram refuses the delete. */
  const dismissStale = (cb: TgCallback): Promise<unknown> =>
    dismissCard(api, cb, () =>
      api.call("editMessageReplyMarkup", {
        chat_id: cb.chatId,
        message_id: cb.messageId,
        reply_markup: { inline_keyboard: [] },
      }),
    );

  async function onCallback(cb: TgCallback): Promise<void> {
    const lines = APPROVAL_LINES[deps.language()];
    const parsed = parseCallback(cb.data);
    if (parsed === undefined) {
      await answerQuery(cb.id, lines.expired);
      return;
    }
    const { requestId, revision, prefix, choice } = parsed;
    if (answering.has(requestId)) {
      await answerQuery(cb.id, lines.expired);
      return;
    }
    answering.add(requestId);
    try {
      const requests = (await controller.requests?.()) ?? [];
      const request = requests.find((candidate) => candidate.requestId === requestId);
      const digest = request?.digest ?? "";
      // The row is the truth: a request that is missing, was outgrown (another revision) or shows a
      // different action than the button names is refused here, exactly as a voice answer is. A
      // question row is refused the same way — its answer is a `ch:` button, never allow or deny
      // (s-ask-2) — and the dead card still leaves the chat (s-card-3).
      if (
        request === undefined ||
        request.kind === "question" ||
        request.revision !== revision ||
        !digest.startsWith(prefix)
      ) {
        await answerQuery(cb.id, lines.expired);
        await dismissStale(cb);
        return;
      }

      // A high-risk allow only arms the one-time confirm; no answer reaches the controller yet.
      if (choice === "a" && (request.risk ?? "normal") === "high") {
        confirm.set(requestId, deps.now() + CONFIRM_MS);
        const buttons = rowButtons(request, lines.confirmAllow, "c", lines.deny, "d");
        const confirmText = approvalTelegramText(request, deps.language());
        await edit(cb, confirmText, buttons === undefined ? undefined : { inline_keyboard: [buttons] });
        await answerQuery(cb.id, lines.confirmAsked);
        return;
      }
      if (choice === "c") {
        const deadline = confirm.get(requestId);
        if (deadline === undefined || deps.now() >= deadline) {
          if (deadline !== undefined) confirm.delete(requestId);
          await answerQuery(cb.id, lines.expired);
          // The confirm window is over: this card can never be confirmed, so it leaves the chat
          // like every other expired tap (s-card-3).
          await dismissStale(cb);
          return;
        }
        confirm.delete(requestId);
      }

      const decision = choice === "d" ? "deny" : "allow";
      const result = await controller.answer(requestId, decision, revision, digest, { via: "telegram" });
      // The controller refused — another channel answered first, or the request ran out. The tap
      // is told so and records no answer of its own, and the dead card still leaves the chat
      // (s-card-3): whatever decided the request, these buttons will never work again.
      if (typeof result !== "string") {
        await answerQuery(cb.id, lines.expired);
        await dismissStale(cb);
        return;
      }
      deps.onAnswered(requestId);
      const outcome = result === "approved" ? "allow" : result === "refused" ? "refused" : "deny";
      const language = deps.language();
      const line = FIXED_LINES[language].approvalResult(outcome);
      // The card is decided: it leaves the chat, and the old edit (the result line, keyboard gone)
      // runs only when Telegram refuses the delete.
      const dismiss = () => dismissCard(api, cb, () => edit(cb, `${approvalTelegramText(request, language)}\n${line}`));
      await answerQuery(cb.id, line);
      await dismiss();
    } finally {
      answering.delete(requestId);
    }
  }

  return { onCallback };
}
