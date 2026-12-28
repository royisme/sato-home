// The Telegram channel (architecture 9): while the page is closed it is the only way a message
// reaches the owner's phone. `send` never throws — a failure is a `{ok: false, reason}` the caller
// reports. The agent's words go formatted as Telegram entities, with a plain fallback (k-tgrich-1);
// a host line stays plain unless its caller passes its own card entities (k-tg-cards-1).
//
// One-way on purpose: no `getUpdates`, no buttons — the poll and the approval buttons are
// `channels/telegram/telegram-poll.ts` and `channels/telegram/telegram-approval.ts`. An approval still needs the owner's
// tap or voice (architecture 8), so a text is never an approval.
//
// The wire and the chunking live in `channels/telegram/telegram-api.ts` (grammY's autoRetry owns the retrying
// now); this module holds the policy: which chat is written to (`allowedChats[0]`, the owner's
// own), one send queue per chat so a phone never sees two messages interleaved, and a per-chat
// cooldown after a long 429.
//
// Caller: `channels/telegram/telegram-escalate.ts`; `run.ts` builds it from `resolveEnv()` and skips when it is undefined.

import type { MessageEntity } from "grammy/types";
import type { Conv, ThreadConv } from "../../coordinator/journal";
import { chunkText, createTelegramApi } from "./telegram-api";
import { chunkFormatted, formatMarkdown, type FormattedText } from "./telegram-format";

/** One text's answer: the message id of every chunk, or a reason with no token in it. */
export type TelegramResult = { ok: true; messageIds: number[] } | { ok: false; reason: string };

export type TelegramDeps = {
  /** `TELEGRAM_BOT_TOKEN`; absent means Telegram is not configured and this module is not built. */
  token: string | undefined;
  /**
   * `TELEGRAM_CHAT_ID` parsed by `parseAllowedChats`: numeric ids only, so a public repository
   * carries no chat id. Empty means the channel is off (default deny).
   */
  allowedChats: number[];
  /** Injected by a test: the fake server's `http://127.0.0.1:<port>`. */
  baseUrl?: string;
  /** Injected by a test or to reuse one client; the global `fetch` otherwise. */
  fetch?: typeof fetch;
  /** No longer used (the retry is grammY's autoRetry, s-tg-18); tests still pass it. */
  sleep?: (ms: number) => Promise<void>;
  /** Epoch milliseconds; a test pins the clock for the cooldown. */
  now?: () => number;
  /**
   * A send that names its `source` reached the phone (k-coord-1): `run.ts` writes it to the journal of
   * `conv`, the thread of the send's topic or `telegram` (k-tgtopic-1), so that conversation's history
   * holds what the phone got outside a turn.
   */
  onSent?: (full: string, source: string, messageIds: number[], task: string | undefined, conv: Conv) => void;
  onStage?: (stage: string, fields?: Record<string, unknown>) => void;
};

/**
 * The sender of a text or file sent outside a coordinator turn (k-coord-1); the turn's own reply
 * names none, because intake records it. `topic` is the private-chat topic the send goes into, sent
 * as `message_thread_id`, and the thread a sourced send is journaled in (k-tgtopic-1): one field
 * carries both, so a send cannot go into a topic and be journaled elsewhere.
 */
export type SendSource = { source?: string; task?: string; topic?: SendTopic };

/** A thread's topic as a send names it (k-tgtopic-1). */
export type SendTopic = { conv: ThreadConv; id: number };

export type Telegram = {
  /**
   * One text to the owner, chunked at Telegram's limit; the reply markup, when there is one, goes
   * on the last chunk only, and a reply threads on the first chunk only. `silent` (s-tg-7) puts
   * `disable_notification` on every chunk: the task cards reach the phone without a sound. A
   * `topic` goes on every chunk (k-tgtopic-1). `markdown` means the agent's own Markdown: plain
   * text with Telegram entities. `entities` (k-tg-cards-1) are a host card's own spans over `text`,
   * sliced with the chunks; with `markdown` they are ignored. Either way a 400 resends the chunk
   * plain once. Never throws, and a reason never contains the token.
   */
  send(
    text: string,
    options?: {
      replyMarkup?: object;
      replyTo?: number;
      silent?: boolean;
      markdown?: true;
      entities?: MessageEntity[];
      disableLinkPreview?: boolean;
      /** Custom journal line for `onSent`, or `null` to omit this message from the journal/history (e.g. `/web` sign-in URLs). */
      journalText?: string | null;
    } & SendSource,
  ): Promise<TelegramResult>;
  /**
   * One file as a photo, a document or a voice note (s-tg-10, `durationS` is its `duration`), through the same queue, cooldown and retry as `send`. The
   * caption is cut at 1024 characters; a photo Telegram refuses (400) is sent once as a document.
   */
  sendFile(
    as: "photo" | "document" | "voice",
    file: { name: string; bytes: Uint8Array; type: string },
    options?: { caption?: string; replyTo?: number; silent?: boolean; durationS?: number } & SendSource,
  ): Promise<TelegramResult>;
};

/** Telegram's caption limit (hermes `_caption_1024`, adapter.py:5167-5168). */
const CAPTION_LIMIT = 1024;

/** `TELEGRAM_CHAT_ID` as numeric ids: comma split, trimmed, integers kept, the rest dropped. */
export function parseAllowedChats(value: string | undefined): number[] {
  if (value === undefined) return [];
  return value.split(",").flatMap((part) => {
    const trimmed = part.trim();
    return /^-?\d+$/.test(trimmed) ? [Number(trimmed)] : [];
  });
}

export function createTelegram(deps: TelegramDeps): Telegram | undefined {
  const { token, allowedChats } = deps;
  if (token === undefined || token === "" || allowedChats.length === 0) return undefined;
  const api = createTelegramApi({ ...deps, token });
  // The owner's private chat is the only chat this bot ever writes to.
  const chat = allowedChats[0]!;
  const now = deps.now ?? (() => Date.now());
  /** One queue per chat: each send waits for the previous one to the same chat to finish. */
  const tails = new Map<number, Promise<unknown>>();
  /** The epoch ms until which a long 429 holds every further send to that chat. */
  const cooldownUntil = new Map<number, number>();

  const sendNow = async (
    text: string,
    replyMarkup?: object,
    replyTo?: number,
    silent?: boolean,
    thread?: number,
    markdown?: true,
    disableLinkPreview?: boolean,
    entities?: MessageEntity[],
  ): Promise<TelegramResult> => {
    const until = cooldownUntil.get(chat);
    if (until !== undefined) {
      if (now() < until) return { ok: false, reason: `cooldown until ${new Date(until).toISOString()}` };
      cooldownUntil.delete(chat);
    }
    let chunks: FormattedText[];
    let formatted = markdown === true || (entities !== undefined && entities.length > 0);
    try {
      chunks = markdown
        ? chunkFormatted(formatMarkdown(text))
        : formatted ? chunkFormatted({ text, entities: entities ?? [] }) : chunkText(text).map((text) => ({ text, entities: [] }));
    } catch {
      // Do not log parser errors: they may quote the agent's text (k-tgrich-1).
      deps.onStage?.("telegram_format_fallback", { reason: "format_failed" });
      formatted = false;
      chunks = chunkText(text).map((text) => ({ text, entities: [] }));
    }
    const messageIds: number[] = [];
    for (let index = 0; index < chunks.length; index += 1) {
      const isFirst = index === 0;
      const isLast = index === chunks.length - 1;
      const chunk = chunks[index]!;
      const params = {
        chat_id: chat,
        text: chunk.text,
        ...(thread === undefined ? {} : { message_thread_id: thread }),
        ...(silent ? { disable_notification: true } : {}),
        ...(disableLinkPreview ? { link_preview_options: { is_disabled: true } } : {}),
        ...(isFirst && replyTo !== undefined
          ? {
              reply_parameters: {
                message_id: replyTo,
                allow_sending_without_reply: true,
              },
            }
          : {}),
        ...(isLast && replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
      };
      let result = await api.call<{ message_id: number }>("sendMessage", {
        ...params,
        ...(chunk.entities.length === 0 ? {} : { entities: chunk.entities }),
      });
      if (!result.ok && result.status === 400 && formatted) {
        deps.onStage?.("telegram_format_fallback", { reason: "telegram_400" });
        result = await api.call<{ message_id: number }>("sendMessage", params);
      }
      if (!result.ok) {
        // A 429 too long to wait inline (hermes): hold this chat until the retry passes.
        if (result.retryAfterS !== undefined) cooldownUntil.set(chat, now() + result.retryAfterS * 1000);
        return { ok: false, reason: result.reason };
      }
      messageIds.push(result.result.message_id);
    }
    return { ok: true, messageIds };
  };

  const sendFileNow = async (
    as: "photo" | "document" | "voice",
    file: { name: string; bytes: Uint8Array; type: string },
    options?: { caption?: string; replyTo?: number; silent?: boolean; durationS?: number; topic?: SendTopic },
  ): Promise<TelegramResult> => {
    const until = cooldownUntil.get(chat);
    if (until !== undefined) {
      if (now() < until) return { ok: false, reason: `cooldown until ${new Date(until).toISOString()}` };
      cooldownUntil.delete(chat);
    }
    const fields: Record<string, string | number | boolean> = {
      chat_id: chat,
      ...(options?.topic === undefined ? {} : { message_thread_id: options.topic.id }),
      ...(options?.caption === undefined ? {} : { caption: options.caption.slice(0, CAPTION_LIMIT) }),
      ...(options?.silent ? { disable_notification: true } : {}),
      ...(options?.durationS === undefined ? {} : { duration: options.durationS }),
      ...(options?.replyTo === undefined
        ? {}
        : {
            reply_parameters: JSON.stringify({
              message_id: options.replyTo,
              allow_sending_without_reply: true,
            }),
          }),
    };
    const attempt = (kind: "photo" | "document" | "voice") =>
      api.upload<{ message_id: number }>(
        kind === "photo" ? "sendPhoto" : kind === "voice" ? "sendVoice" : "sendDocument",
        fields,
        { field: kind, ...file },
      );
    let result = await attempt(as);
    // Hermes falls back to a document when the photo is refused (adapter.py:5337-5355).
    if (!result.ok && as === "photo" && result.status === 400) result = await attempt("document");
    if (!result.ok) {
      if (result.retryAfterS !== undefined) cooldownUntil.set(chat, now() + result.retryAfterS * 1000);
      return { ok: false, reason: result.reason };
    }
    return { ok: true, messageIds: [result.result.message_id] };
  };

  /** Runs `job` after the previous send to the chat; a failure does not poison the queue. */
  const queued = (job: () => Promise<TelegramResult>): Promise<TelegramResult> => {
    const previous = tails.get(chat) ?? Promise.resolve();
    const mine = previous.then(job);
    tails.set(chat, mine.catch(() => undefined));
    return mine;
  };

  /** A sent text with a `source` is told to `onSent`; a failed one is not, the phone never got it. */
  const told = (
    result: TelegramResult,
    full: string,
    options: (SendSource & { journalText?: string | null }) | undefined,
  ): TelegramResult => {
    if (!result.ok || options?.source === undefined || options.journalText === null) return result;
    deps.onSent?.(options.journalText ?? full, options.source, result.messageIds, options.task, options.topic?.conv ?? "telegram");
    return result;
  };

  return {
    send(text, options) {
      return queued(() =>
        sendNow(text, options?.replyMarkup, options?.replyTo, options?.silent, options?.topic?.id, options?.markdown, options?.disableLinkPreview, options?.entities),
      ).then((result) => told(result, text, options));
    },
    sendFile(as, file, options) {
      const full = options?.caption === undefined ? `[${as} ${file.name}]` : `[${as} ${file.name}] ${options.caption}`;
      return queued(() => sendFileNow(as, file, options)).then((result) => told(result, full, options));
    },
  };
}
