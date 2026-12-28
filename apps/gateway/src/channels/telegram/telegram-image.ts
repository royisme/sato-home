// The owner's picture (s-tg-16): Telegram's file is fetched into memory and handed to the
// chat's ref store. The bytes stay in memory — never a file — and no stage
// ever carries them: only the reason a picture was refused is logged.
//
// A picture is refused before anything is fetched when it is too big or of a type the model
// providers do not take inline, so a refused picture spends nothing. A failed download gets the
// fixed line, like every other failure on this channel.
//
// Callers: `channels/telegram/telegram-channel.ts` and the tests.

import { IMAGE_MAX_BYTES, IMAGE_MIME, type RoleImage } from "../../agent/image-refs";
import type { Lang } from "../../voice/host-lines";
import type { SendTopic, Telegram } from "./telegram";
import type { createTelegramApi } from "./telegram-api";
import { IMAGE_LINES } from "./telegram-lines";
import type { TgMessage } from "./telegram-poll";

/** The download may take this long before it is a failure. */
const DOWNLOAD_TIMEOUT_MS = 30_000;

export type TelegramImageDeps = {
  /** The Bot API client: `getFile` for the path, `download` for the bytes. */
  api: Pick<ReturnType<typeof createTelegramApi>, "call" | "download">;
  telegram: Telegram;
  /** The language of the fixed lines: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export type TelegramImage = {
  /**
   * The picture's bytes and its type, or undefined when the owner was already answered with a
   * fixed line (too big, a type the model does not take, or a failed download), in the message's
   * `topic` (k-tgtopic-1).
   */
  fetchImage(message: TgMessage, topic?: SendTopic): Promise<RoleImage | undefined>;
};

export function createTelegramImage(deps: TelegramImageDeps): TelegramImage {
  const { api, telegram } = deps;
  const onStage = deps.onStage;

  async function fetchImage(message: TgMessage, topic?: SendTopic): Promise<RoleImage | undefined> {
    /** A refusal: the fixed line threaded on the owner's message in its topic, and the stage that says why (never the bytes). */
    const refuse = async (reason: string, line: string): Promise<void> => {
      onStage?.("telegram_image_failed", { reason });
      await telegram.send(line, { replyTo: message.messageId, source: "image", ...(topic === undefined ? {} : { topic }) });
    };
    const image = message.image;
    if (image === undefined) return undefined;
    const lines = IMAGE_LINES[deps.language()];
    // The size and the type are known before anything is fetched: a refused picture costs nothing.
    if (image.sizeBytes !== undefined && image.sizeBytes > IMAGE_MAX_BYTES) {
      await refuse("too big", lines.tooBig);
      return undefined;
    }
    if (image.mime === undefined || !IMAGE_MIME.includes(image.mime)) {
      await refuse(`unsupported type ${image.mime ?? "unknown"}`, lines.wrongType);
      return undefined;
    }
    const file = await api.call<{ file_path: string }>("getFile", { file_id: image.fileId });
    if (!file.ok) {
      await refuse(file.reason, lines.fetchFailed);
      return undefined;
    }
    const downloaded = await api.download(file.result.file_path, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
    if (!downloaded.ok) {
      await refuse(downloaded.reason, lines.fetchFailed);
      return undefined;
    }
    // The cap is on the bytes handed over: Telegram's own size is what it says it is.
    if (downloaded.result.byteLength > IMAGE_MAX_BYTES) {
      await refuse("too big", lines.tooBig);
      return undefined;
    }
    return { data: downloaded.result, mime: image.mime };
  }

  return { fetchImage };
}
