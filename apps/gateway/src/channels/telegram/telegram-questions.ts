// The question cards (s-ask-2): a question the executor asks goes to the owner's phone as one
// card with one button per option — sent at once, also in quiet hours, like a blocking approval —
// and a `ch:` tap answers it. The wire form is the approval buttons' (`ap:`): the request id, the
// revision and a digest prefix in `callback_data` (within Telegram's 64 bytes), the option as an
// index, never free text. The row is re-read on the tap, so a question that is gone, outgrown or
// changed is refused here; every tap ends in exactly one `answerCallbackQuery`, and a tap that
// has decided the card dismisses it — deleted, with today's edit as the fallback (s-card-1). A
// tap refused as stale or expired answers the same toast and dismisses the dead card the same
// way (s-card-3): its buttons can never decide anything again.
//
// evo-a2: a card is recorded in `ha_question_cards` with the real chat and the message that carries the keyboard,
// and any end of the question — an answer on the page or by words, an expiry, a cancel — strips that keyboard
// (`dismissClosed`, run on each attention change). The strip never undoes a claim: an API error leaves the card
// open for the next sweep, and a message Telegram no longer has counts as closed.
//
// Callers: `channels/telegram/telegram-channel.ts` — the `ch:` route, the sweep, and the card sender the question
// bridge (`agent/questions.ts`) receives through `through`.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { QuestionCard, Questions } from "../../agent/questions";
import type { Lang } from "../../voice/host-lines";
import type { SendTopic, Telegram } from "./telegram";
import type { ApiResult, createTelegramApi } from "./telegram-api";
import { dismissCard, GONE } from "./telegram-dismiss-card";
import { QUESTION_LINES } from "./telegram-lines";
import { questionEntities } from "./telegram-card-entities";
import type { TgCallback } from "./telegram-poll";

/** Telegram's own `callback_data` limit, in UTF-8 bytes, as the approval buttons budget it. */
const CALLBACK_LIMIT_BYTES = 64;

/** The digest prefix that fits a uuid-sized request id; a shorter one for a longer id. */
const DIGEST_PREFIX = 12;
const DIGEST_PREFIX_SHORT = 8;

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

/** The card's whole text: the task, the question, and the note that the answer is a button. */
export const questionTelegramText = (
  question: { taskId: string; question: string },
  language: Lang,
): string => `${question.taskId}: ${question.question}\n${QUESTION_LINES[language].note}`;

/**
 * `ch:<requestId>:<revision>:<digestPrefix>:<index>`, within Telegram's 64 bytes: the 12-character
 * digest prefix first, an 8-character one for a longer id, and `undefined` — the card then goes
 * without buttons — when not even that fits.
 */
export function questionCallbackData(
  requestId: string,
  revision: number,
  digest: string,
  index: number,
): string | undefined {
  const of = (prefix: number): string => `ch:${requestId}:${revision}:${digest.slice(0, prefix)}:${index}`;
  const full = of(DIGEST_PREFIX);
  if (utf8Bytes(full) <= CALLBACK_LIMIT_BYTES) return full;
  const short = of(DIGEST_PREFIX_SHORT);
  return utf8Bytes(short) <= CALLBACK_LIMIT_BYTES ? short : undefined;
}

/** The form above, split from the right so a request id with a ":" in it still parses. */
export function parseQuestionCallback(
  data: string,
): { requestId: string; revision: number; prefix: string; index: number } | undefined {
  const parts = data.split(":");
  if (parts.length < 5 || parts[0] !== "ch") return undefined;
  const index = parts.at(-1);
  const prefix = parts.at(-2);
  const revision = parts.at(-3);
  const requestId = parts.slice(1, -3).join(":");
  if (
    !/^[0-3]$/.test(index ?? "") ||
    prefix === undefined ||
    !/^[0-9a-f]{1,12}$/.test(prefix) ||
    revision === undefined ||
    !/^\d+$/.test(revision) ||
    requestId === ""
  ) {
    return undefined;
  }
  return { requestId, revision: Number(revision), prefix, index: Number(index) };
}

/** One button per option, one row each; `undefined` when any `callback_data` does not fit. */
export function questionKeyboard(card: QuestionCard): object | undefined {
  const buttons = card.options.map((option, index) => {
    const data = questionCallbackData(card.requestId, card.revision, card.digest, index);
    return data === undefined ? undefined : { text: option, callback_data: data };
  });
  return buttons.some((button) => button === undefined)
    ? undefined
    : { inline_keyboard: buttons.map((button) => [button!]) };
}

type OpenCard = { request_id: string; chat_id: number; message_id: number };

export type TelegramQuestionsDeps = {
  database: SqliteDatabase;
  /** The owner's chat every card is sent to (`allowedChats[0]`): `TelegramResult` does not carry it. */
  chatId: number;
  now(): number;
  api: Pick<ReturnType<typeof createTelegramApi>, "call">;
  telegram: Telegram;
  /** The live topic of the task's thread (`topics.ofTask`, k-tgtopic-1): the card goes there. Absent, to main. */
  topic?(taskId: string): Promise<SendTopic | undefined>;
  /** The question bridge: the rows it still lists, and the one answer a tap gives. */
  questions: Pick<Questions, "pending" | "answer">;
  /** The language of the fixed lines: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export function createTelegramQuestions(deps: TelegramQuestionsDeps): {
  /** One card at once, quiet hours included: a question blocks its task, like an approval. */
  sendCard(card: QuestionCard): Promise<boolean>;
  onCallback(cb: TgCallback): Promise<void>;
  /** Strips the keyboard of every open card whose question is no longer pending; never throws. */
  dismissClosed(): Promise<void>;
} {
  const { api, telegram, questions } = deps;
  /** The request ids a tap is being answered for: a second tap in that window says expired. */
  const answering = new Set<string>();

  const answerQuery = (id: string, text: string): Promise<ApiResult<unknown>> =>
    api.call("answerCallbackQuery", { callback_query_id: id, text });

  /** The text it was sent with, with the keyboard gone. */
  const edit = (cb: TgCallback, text: string): Promise<ApiResult<unknown>> =>
    api.call("editMessageText", { chat_id: cb.chatId, message_id: cb.messageId, text });

  /** The stale refusal's dismiss: the row is gone, so the fallback cannot rebuild the card's text —
   * it only strips the buttons, and no dead button stays when Telegram refuses the delete. */
  const dismissStale = (cb: TgCallback): Promise<boolean> =>
    dismissCard(api, cb, () =>
      api.call("editMessageReplyMarkup", {
        chat_id: cb.chatId,
        message_id: cb.messageId,
        reply_markup: { inline_keyboard: [] },
      }),
    );

  const markClosed = (chatId: number, messageId: number): Promise<unknown> =>
    deps.database.run(
      "UPDATE ha_question_cards SET closed_at = ? WHERE chat_id = ? AND message_id = ? AND closed_at IS NULL",
      deps.now(), chatId, messageId,
    );

  /** A tapped card is recorded closed only when it is gone from the chat; otherwise its row stays open for the sweep. */
  const closeTapped = async (cb: TgCallback, requestId: string, gone: boolean): Promise<void> => {
    if (gone) await markClosed(cb.chatId, cb.messageId);
    else deps.onStage?.("question_card_dismiss_failed", { request: requestId, reason: "delete and edit both failed" });
  };

  /** One card: closed in the row when its keyboard is gone, left open when Telegram could not be reached. */
  const stripKeyboard = async (open: OpenCard): Promise<void> => {
    const result = await api.call("editMessageReplyMarkup", {
      chat_id: open.chat_id,
      message_id: open.message_id,
      reply_markup: { inline_keyboard: [] },
    });
    if (result.ok || GONE.test(result.reason)) await markClosed(open.chat_id, open.message_id);
    else deps.onStage?.("question_card_dismiss_failed", { request: open.request_id, reason: result.reason });
  };

  /** Sweeps run one at a time, so two attention changes never strip the same card twice. */
  let sweeping: Promise<void> = Promise.resolve();
  const dismissClosed = (): Promise<void> => {
    sweeping = sweeping.then(async () => {
      try {
        const open = await deps.database.all<OpenCard>(
          `SELECT c.request_id, c.chat_id, c.message_id FROM ha_question_cards c
             JOIN ha_requests r ON r.id = c.request_id
            WHERE c.closed_at IS NULL AND r.status <> 'pending'`,
        );
        for (const card of open) await stripKeyboard(card);
      } catch (error) {
        deps.onStage?.("question_card_sweep_failed", { reason: error instanceof Error ? error.message : String(error) });
      }
    });
    return sweeping;
  };

  /** The card's own message, once the send is acknowledged; a question that ended meanwhile is stripped at once. */
  const recordCard = async (card: QuestionCard, messageId: number): Promise<void> => {
    await deps.database.run(
      "INSERT OR IGNORE INTO ha_question_cards (request_id, chat_id, message_id) VALUES (?, ?, ?)",
      card.requestId, deps.chatId, messageId,
    );
    const row = await deps.database.get<{ status: string }>("SELECT status FROM ha_requests WHERE id = ?", card.requestId);
    if (row?.status !== "pending") await dismissClosed();
  };

  return {
    dismissClosed,
    async sendCard(card) {
      // Not silent on purpose: an approval that blocks a task reaches the phone at night, and so
      // does the question that blocks this one.
      const topic = await deps.topic?.(card.taskId);
      const text = questionTelegramText(card, deps.language());
      const result = await telegram.send(text, {
        entities: questionEntities(text),
        replyMarkup: questionKeyboard(card),
        source: "questions",
        task: card.taskId,
        ...(topic === undefined ? {} : { topic }),
      });
      if (!result.ok) {
        deps.onStage?.("question_card_failed", { task: card.taskId, reason: result.reason });
        return false;
      }
      // The keyboard rides on the last chunk of a long text.
      const messageId = result.messageIds.at(-1);
      if (messageId !== undefined && questionKeyboard(card) !== undefined) await recordCard(card, messageId);
      return true;
    },
    async onCallback(cb) {
      const lines = QUESTION_LINES[deps.language()];
      const parsed = parseQuestionCallback(cb.data);
      if (parsed === undefined) {
        await answerQuery(cb.id, lines.expired);
        return;
      }
      const { requestId, revision, prefix, index } = parsed;
      if (answering.has(requestId)) {
        await answerQuery(cb.id, lines.expired);
        return;
      }
      answering.add(requestId);
      try {
        // The row is the truth: the option is read from it, never from the wire.
        const request = (await questions.pending()).find((row) => row.requestId === requestId);
        const digest = request?.digest ?? "";
        if (
          request === undefined ||
          request.revision !== revision ||
          !digest.startsWith(prefix) ||
          index >= request.options.length
        ) {
          await answerQuery(cb.id, lines.expired);
          await closeTapped(cb, requestId, await dismissStale(cb));
          return;
        }
        const option = request.options[index]!;
        const result = await questions.answer(requestId, option, revision, digest, "telegram");
        // The bridge refused — another channel answered first, or the row ran out. The tap is told
        // so and records no answer of its own, and the dead card still leaves the chat (s-card-3):
        // whatever answered the question, these buttons will never work again.
        if (result !== "answered") {
          await answerQuery(cb.id, lines.expired);
          await closeTapped(cb, requestId, await dismissStale(cb));
          return;
        }
        const line = lines.chosen(option);
        await answerQuery(cb.id, line);
        await closeTapped(
          cb,
          requestId,
          await dismissCard(api, cb, () => edit(cb, `${questionTelegramText(request, deps.language())}\n${line}`)),
        );
      } finally {
        answering.delete(requestId);
      }
    },
  };
}
