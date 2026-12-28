// The long-poll loop on grammY (s-tg-18): `bot.start()` owns the getUpdates calls, the offset
// and the error backoff (docs/telegram-design.md). Our part is the policy around it: a small
// seen file so a restart does not replay an old tap (hermes: remember completed `update_id`s) as
// a middleware that drops an already-seen `update_id`, the allowlist before anything is handled,
// and a health timestamp that says when the wire last answered. A callback is handed to the
// approval buttons (s-tg-3); a message from the owner is handed to `handlers.onMessage`, which
// only queues — the poll never waits for a turn, so a button tap behind a text is handled at
// once. A text is still never an approval (architecture 8): it goes to the conversation as data.
// Updates are handled one at a time, in order, because Telegram orders a chat's updates.
//
// Callers: `channels/telegram/telegram-channel.ts` and the tests.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { GrammyError, type Bot, type Context } from "grammy";
import type { createTelegramApi } from "./telegram-api";
import { richMessageText } from "./telegram-rich-text";
import type { TgTopic } from "./telegram-topics";

/** One inline button as the tapped message carries it (k-chan-1: the agent's button label is read here). */
export type TgButton = { text: string; callback_data?: string };

/**
 * What s-tg-3 receives: one owner button tap, already through the allowlist. `keyboard` is the
 * tapped message's own inline keyboard, when Telegram sent it (k-chan-1). `topic` is the private-chat
 * topic of the tapped message, by the same rule as a message's (k-tgtopic-1).
 */
export type TgCallback = { id: string; chatId: number; fromId: number; messageId: number; data: string; keyboard?: TgButton[][]; topic?: number };

/** One voice note from the owner (s-tg-6): what transcribing it needs, nothing more. */
export type TgVoice = { fileId: string; durationS: number; sizeBytes: number | undefined };

/**
 * One picture from the owner (s-tg-16): the file to fetch, its size and its type. Telegram sends a
 * photo in several sizes; the largest one is the file. A document carries its own mime type.
 */
export type TgImage = { fileId: string; sizeBytes?: number; mime?: string };

/**
 * One file from the owner that is not a picture (a Telegram document of any other type, an audio
 * file, a video or a round video note; sent or forwarded): the file to fetch, the owner's file name,
 * its type and its size.
 */
export type TgDocument = { fileId: string; name?: string; mime?: string; sizeBytes?: number };

/** The replied-to message metadata Telegram attaches when the owner replies to a message (k-tgreplyto-1). */
export type TgReplyTo = { messageId: number; text: string | undefined; byBot: boolean };

/**
 * One message from the owner: `text` is undefined for a picture or a file without a caption, a
 * sticker or the rest; a voice note carries `voice`, a picture carries `image`, any other document,
 * an audio file or a video carries `document`, and everything else without text gets the chat's fixed line.
 */
export type TgMessage = {
  chatId: number;
  messageId: number;
  text: string | undefined;
  voice?: TgVoice;
  image?: TgImage;
  document?: TgDocument;
  replyTo?: TgReplyTo;
  /**
   * The private-chat topic the message is in (k-tgtopic-1): set only when `is_topic_message` is true
   * and `message_thread_id` is a number. `name` is from `forum_topic_created` on the message or on
   * the message it replies to; `created` says the message itself carries the topic's creation.
   */
  topic?: TgTopic;
  /** The album the message belongs to (`media_group_id`); the chat answers a whole album as one turn (k-tg-richtext-1). */
  mediaGroupId?: string;
};

export type PollHandlers = {
  onCallback(callback: TgCallback): Promise<void>;
  /** One message from the owner's chat, queued by the handler; the answer is never awaited here. */
  onMessage(message: TgMessage): void;
};

/** One Bot API update with only the fields the loop reads. */
type TgUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    text?: string;
    /** The caption of a picture or a document: the owner's words with the picture (s-tg-16). */
    caption?: string;
    /** A rich message (Bot API 10.1): its words when there is no `text` or `caption` (k-tg-richtext-1). */
    rich_message?: unknown;
    /** The album of a picture or a file. */
    media_group_id?: string;
    /** A voice note (s-tg-6), transcribed; an `audio` file is a file like a document. */
    voice?: { file_id: string; duration: number; file_size?: number };
    /** The same photo in several sizes; the largest one is the file (s-tg-16). */
    photo?: TgPhotoSize[];
    /** A document: an image one is a picture (s-tg-16), any other is a file. */
    document?: TgFileField;
    /** An audio file (an .mp3 and the like), a video, a round video note: each is a file. */
    audio?: TgFileField;
    video?: TgFileField;
    video_note?: { file_id: string; file_size?: number };
    /** The replied-to message when the owner tapped Reply (k-tgreplyto-1). */
    reply_to_message?: {
      message_id: number;
      text?: string;
      caption?: string;
      rich_message?: unknown;
      from?: { is_bot?: boolean };
      /** In a topic, Telegram may attach the topic's creation here (k-tgtopic-1). */
      forum_topic_created?: { name: string };
    };
    /** The private-chat topic of the message (Bot API 9.3, k-tgtopic-1). */
    message_thread_id?: number;
    is_topic_message?: boolean;
    /** The service message of a topic's creation (k-tgtopic-1). */
    forum_topic_created?: { name: string };
    /** Selected text when the owner quoted a part of the replied-to message. */
    quote?: { text?: string };
    chat?: { id: number; type: string };
  };
  callback_query?: {
    id: string;
    from?: { id: number };
    data?: string;
    message?: {
      message_id: number;
      chat?: { id: number; type: string };
      reply_markup?: { inline_keyboard?: TgButton[][] };
      /** The tapped message's private-chat topic (Bot API 9.3, k-tgtopic-1). */
      message_thread_id?: number;
      is_topic_message?: boolean;
    };
  };
};

/** A file field of a message as the Bot API sends it (document, audio, video). */
type TgFileField = { file_id: string; file_name?: string; mime_type?: string; file_size?: number };

/** One size of a photo (s-tg-16): the same picture, smaller or bigger. */
type TgPhotoSize = { file_id: string; width?: number; height?: number; file_size?: number };

/** The picture's pixels, when Telegram gave them. */
const pixelsOf = (size: TgPhotoSize): number | undefined =>
  size.width === undefined || size.height === undefined ? undefined : size.width * size.height;

/**
 * The photo's largest size: the one with the most pixels, or the biggest file when the pixels are
 * unknown. Telegram sends the same picture in several sizes, and the largest one is the file.
 */
const largestPhoto = (sizes: TgPhotoSize[]): TgPhotoSize | undefined => {
  let best: TgPhotoSize | undefined;
  for (const size of sizes) {
    if (best === undefined) {
      best = size;
      continue;
    }
    const pixels = pixelsOf(size);
    const bestPixels = pixelsOf(best);
    if (pixels !== undefined && (bestPixels === undefined || pixels > bestPixels)) best = size;
    else if (pixels === undefined && bestPixels === undefined && (size.file_size ?? 0) > (best.file_size ?? 0)) {
      best = size;
    }
  }
  return best;
};

/**
 * The picture of one message: a photo's largest size, or a document of an image type. Any other
 * document, an audio file or a video is a file (`fileOf`); a sticker and the rest get the chat's fixed line.
 */
const imageOf = (message: NonNullable<TgUpdate["message"]>): TgImage | undefined => {
  const photo = largestPhoto(message.photo ?? []);
  if (photo !== undefined) {
    // Telegram's photos are JPEG; the Bot API gives a photo no mime type of its own.
    return {
      fileId: photo.file_id,
      ...(photo.file_size === undefined ? {} : { sizeBytes: photo.file_size }),
      mime: "image/jpeg",
    };
  }
  const document = message.document;
  if (document !== undefined && document.mime_type !== undefined && document.mime_type.startsWith("image/")) {
    return {
      fileId: document.file_id,
      ...(document.file_size === undefined ? {} : { sizeBytes: document.file_size }),
      mime: document.mime_type,
    };
  }
  return undefined;
};

/**
 * The file of a message that has no picture: a document, an audio file, a video, or a round video
 * note (always MP4, and Telegram gives it no type or name of its own).
 */
const fileOf = (message: NonNullable<TgUpdate["message"]>): TgDocument | undefined => {
  const note = message.video_note;
  const field: TgFileField | undefined =
    message.document ?? message.audio ?? message.video ?? (note === undefined ? undefined : { ...note, mime_type: "video/mp4" });
  if (field === undefined) return undefined;
  return {
    fileId: field.file_id,
    ...(field.file_name === undefined ? {} : { name: field.file_name }),
    ...(field.mime_type === undefined ? {} : { mime: field.mime_type }),
    ...(field.file_size === undefined ? {} : { sizeBytes: field.file_size }),
  };
};

export type TelegramPollDeps = {
  /** Built by `createTelegramApi`; the poll runs its long polling on the api's own `bot`. */
  api: ReturnType<typeof createTelegramApi>;
  /** `TELEGRAM_CHAT_ID` parsed: the owner's private chat, the only one read here (default deny). */
  allowedChats: number[];
  handlers: PollHandlers;
  /** `.local/telegram-updates.json`: the last completed update ids, loaded on start. */
  seenPath: string;
  /** Epoch milliseconds; a test pins the health timestamp's clock. */
  now?: () => number;
  onStage?: (stage: string, fields?: Record<string, unknown>) => void;
};

export type TelegramPoll = {
  start(): void;
  stop(): Promise<void>;
  lastPoll(): number;
  /** When the wire last ANSWERED a getUpdates; undefined before the first answer, so startup is
   * not mistaken for a success (the home card reads this, s-home-1a). */
  lastSuccess(): number | undefined;
};

/** The update types the allowlist above reads; grammY is told to ask for exactly these. */
const ALLOWED_UPDATES = ["message", "callback_query"] as const;
/** The seen file keeps this many update ids. */
const SEEN_LIMIT = 100;

/** The topic of a message: its id, the name when Telegram sent one, and whether the message is its creation. */
const topicOf = (id: number, name: string | undefined, created: boolean): TgTopic => ({
  id,
  ...(name === undefined ? {} : { name }),
  ...(created ? { created } : {}),
});

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createTelegramPoll(deps: TelegramPollDeps): TelegramPoll {
  const { api, allowedChats, handlers, seenPath } = deps;
  const bot: Bot = api.bot;
  const onStage = deps.onStage;
  const now = deps.now ?? (() => Date.now());
  let lastPollAt = now();
  // Undefined until the wire first ANSWERED a getUpdates: `lastPollAt` starts at now(), so only
  // this one tells a channel that never reached Telegram from one that did.
  let lastSuccessAt: number | undefined;
  let running: Promise<void> = Promise.resolve();

  /** The seen ids; a missing or unreadable file starts empty. */
  function loadSeen(): number[] {
    try {
      const parsed = JSON.parse(readFileSync(seenPath, "utf8")) as { updateIds?: unknown };
      return Array.isArray(parsed.updateIds) ? parsed.updateIds.filter((id) => typeof id === "number") : [];
    } catch {
      return [];
    }
  }

  /** The last SEEN_LIMIT ids, written to a temp file first so a crash never leaves half a file. */
  function saveSeen(seen: number[]): void {
    writeFileSync(`${seenPath}.tmp`, JSON.stringify({ updateIds: seen.slice(-SEEN_LIMIT) }));
    renameSync(`${seenPath}.tmp`, seenPath);
  }

  // The health probe's timestamp: fresh when the wire last ANSWERED a getUpdates (an empty batch
  // counts). A failed attempt (a dead network) leaves it stale, so the telegram probe goes
  // unhealthy instead of reporting a loop that never reached Telegram.
  bot.api.config.use(async (prev, method, payload, signal) => {
    const result = await prev(method, payload, signal);
    if (method === "getUpdates" && result.ok) {
      lastPollAt = now();
      lastSuccessAt = lastPollAt;
    }
    return result;
  });

  // A restart does not replay what the last run completed (at most once): the ids the seen file
  // holds are dropped, and every update this run hands over is recorded as completed on the spot.
  const seen = new Set<number>();
  bot.use(async (ctx: Context, next) => {
    const updateId = ctx.update.update_id;
    if (seen.has(updateId)) return; // Telegram replayed a completed update.
    try {
      await next();
    } finally {
      seen.add(updateId);
      saveSeen([...seen]);
    }
  });

  /** One update through the allowlist: the owner's own tap or message in their private chat. */
  bot.use(async (ctx: Context) => {
    // boundary: grammY's Update type is looser than the TgUpdate fields we read
    const update = ctx.update as unknown as TgUpdate;
    const query = update.callback_query;
    const message = update.message;
    const chat = query?.message?.chat ?? message?.chat;
    const fromOwner = query === undefined || query.from?.id === chat?.id;
    if (chat === undefined || chat.type !== "private" || !allowedChats.includes(chat.id) || !fromOwner) {
      // Default deny: anything else is dropped silently, and the stage says only which update.
      onStage?.("telegram_dropped", { update_id: update.update_id });
      return;
    }
    if (query === undefined) {
      // The stage says which update and whether there was text, never the body: the words are
      // the owner's, and they belong to the conversation, not to a log.
      const text = message?.text ?? message?.caption ?? richMessageText(message?.rich_message);
      // The topic is an id from Telegram; its name is the owner's, so it is never logged (k-tgtopic-1).
      const topic: TgTopic | undefined =
        message?.is_topic_message === true && typeof message.message_thread_id === "number"
          ? topicOf(message.message_thread_id, message.forum_topic_created?.name ?? message.reply_to_message?.forum_topic_created?.name, message.forum_topic_created !== undefined)
          : undefined;
      onStage?.("telegram_message", {
        update_id: update.update_id,
        has_text: typeof text === "string",
        topic: topic?.id ?? null,
      });
      // Queued, not awaited: the update is marked seen below as today, so a crash during the turn
      // loses that message and never replays it (at most once).
      const voice = message?.voice;
      const image = message === undefined ? undefined : imageOf(message);
      // A document that is not a picture, an audio file or a video is a file; its name is the owner's
      // and is never logged.
      const document = image === undefined && message !== undefined ? fileOf(message) : undefined;
      // A topic's creation that Telegram attaches as the replied-to message is no reply of the owner's.
      const reply = message?.reply_to_message?.forum_topic_created === undefined ? message?.reply_to_message : undefined;
      const replyTo: TgReplyTo | undefined = reply === undefined ? undefined : {
        messageId: reply.message_id,
        text: message?.quote?.text ?? reply.text ?? reply.caption ?? richMessageText(reply.rich_message),
        byBot: reply.from?.is_bot === true,
      };
      handlers.onMessage({
        chatId: chat.id,
        messageId: message!.message_id,
        text,
        ...(voice === undefined
          ? {}
          : { voice: { fileId: voice.file_id, durationS: voice.duration, sizeBytes: voice.file_size } }),
        ...(image === undefined ? {} : { image }),
        ...(document === undefined ? {} : { document }),
        ...(replyTo === undefined ? {} : { replyTo }),
        ...(topic === undefined ? {} : { topic }),
        ...(message?.media_group_id === undefined ? {} : { mediaGroupId: message.media_group_id }),
      });
      return;
    }
    try {
      await handlers.onCallback({
        id: query.id,
        chatId: chat.id,
        fromId: query.from!.id,
        messageId: query.message!.message_id,
        data: query.data ?? "",
        ...(query.message?.reply_markup?.inline_keyboard === undefined ? {} : { keyboard: query.message.reply_markup.inline_keyboard }),
        ...(query.message?.is_topic_message === true && typeof query.message.message_thread_id === "number" ? { topic: query.message.message_thread_id } : {}),
      });
    } catch (error) {
      // One tap failing must not stop the loop or the rest of the batch.
      onStage?.("telegram_callback_failed", { update_id: update.update_id, message: api.scrub(messageOf(error)) });
    }
  });

  // A middleware throw (the onCallback path above lets one through on purpose) is staged here and
  // swallowed, because grammY's default error handler would stop the bot.
  bot.catch(async (error) => {
    onStage?.("telegram_callback_failed", {
      update_id: error.ctx.update.update_id,
      message: api.scrub(messageOf(error.error)),
    });
  });

  return {
    lastPoll: () => lastPollAt,
    lastSuccess: () => lastSuccessAt,
    start() {
      seen.clear();
      for (const id of loadSeen()) seen.add(id);
      running = bot.start({ allowed_updates: ALLOWED_UPDATES }).catch((error: unknown) => {
        // grammY stops its loop on its own only for a 409 (another poller holds the bot) or a 401;
        // its own network-error and 5xx backoff keeps the loop alive and needs no stage.
        onStage?.("telegram_conflict", {
          message:
            error instanceof GrammyError && error.error_code === 409
              ? "another process is polling this bot"
              : api.scrub(messageOf(error)),
        });
      });
    },
    async stop() {
      // The offset confirm grammY sends on stop is best effort: a failing one changes nothing the
      // seen file has not already recorded.
      await bot.stop().catch(() => undefined);
      await running;
    },
  };
}