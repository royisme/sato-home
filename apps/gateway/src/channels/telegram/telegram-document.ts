// The owner's file (a Telegram document that is not a picture, an audio file, a video or a round
// video note): fetched by id, downloaded and
// written under the agent's workspace (`<workspace>/downloads`), then handed to the turn as one line
// of facts: where it is, its size, its type and the owner's own file name. A picture stays in
// memory (s-tg-16); a file is kept on disk, because the agent and its tasks read it with their own
// tools. The host says what arrived and where; what to do with it is the agent's. A file that could
// not be saved is a line of facts too, with the reason, so the agent decides what to tell the owner.
// The file name is the owner's, so no stage ever carries it.
//
// Callers: `channels/telegram/telegram-channel.ts` and the tests.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { createTelegramApi } from "./telegram-api";
import type { TgMessage } from "./telegram-poll";

/** The Bot API's own cap on a file a bot may download with getFile. */
export const DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;
/** A 20 MB file on a slow link: the download may take this long before it is a failure. */
const DOWNLOAD_TIMEOUT_MS = 120_000;
/** A saved name keeps at most this many UTF-8 bytes of the owner's file name (macOS allows 255 per name). */
const NAME_MAX_BYTES = 200;

export type TelegramDocumentDeps = {
  /** The Bot API client: `getFile` for the path, `download` for the bytes. */
  api: Pick<ReturnType<typeof createTelegramApi>, "call" | "download">;
  /** The directory the files are written to; made on the first file. */
  dir: string;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export type TelegramDocument = {
  /** The turn's line for the message's file, saved or not; undefined when the message has none. */
  save(message: TgMessage): Promise<string | undefined>;
};

/** A size as the turn reads it. */
const sizeText = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/**
 * The owner's file name as a safe base name: the last path part, no control characters, no leading
 * dot (never a hidden file), its end (the extension) kept within NAME_MAX_BYTES. With no name left,
 * "file" with the extension its type gives (a video note has no name; an audio file may have none).
 */
export const safeName = (name: string | undefined, mime?: string): string => {
  const last = (name ?? "").split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  let clean = last.replace(/[\u0000-\u001f\u007f]/g, "").replace(/^\.+/, "").trim();
  // A Chinese title is 3 bytes a character: cut by bytes, from the front, by whole characters.
  while (Buffer.byteLength(clean) > NAME_MAX_BYTES) clean = [...clean].slice(1).join("");
  if (clean !== "") return clean;
  const ext = EXTENSIONS[mime ?? ""] ?? mime?.split("/")[1]?.replace(/[^a-z0-9]/gi, "");
  return ext === undefined || ext === "" ? "file" : `file.${ext}`;
};

/** The usual extension of a type whose subtype is not one. */
const EXTENSIONS: Record<string, string> = { "audio/mpeg": "mp3", "audio/mp4": "m4a", "video/quicktime": "mov" };

export function createTelegramDocument(deps: TelegramDocumentDeps): TelegramDocument {
  const { api, dir } = deps;
  const onStage = deps.onStage;

  /** Writes the bytes under a name no other file has: `<message id>-<name>`, then `-2`, `-3`, ... */
  const writeNew = (messageId: number, name: string, bytes: Uint8Array): string => {
    mkdirSync(dir, { recursive: true });
    for (let n = 1; ; n += 1) {
      const path = join(dir, n === 1 ? `${messageId}-${name}` : `${messageId}-${n}-${name}`);
      try {
        writeFileSync(path, bytes, { flag: "wx" });
        return path;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  };

  async function save(message: TgMessage): Promise<string | undefined> {
    const document = message.document;
    if (document === undefined) return undefined;
    const facts = [
      `"${document.name ?? "unnamed"}"`,
      ...(document.sizeBytes === undefined ? [] : [sizeText(document.sizeBytes)]),
      ...(document.mime === undefined ? [] : [document.mime]),
    ].join(", ");
    const notSaved = (reason: string): string => {
      onStage?.("telegram_document_failed", { reason });
      return `[file ${facts}: not saved, ${reason}]`;
    };
    // Telegram's own size is known before anything is fetched: a file over the cap costs nothing.
    if (document.sizeBytes !== undefined && document.sizeBytes > DOCUMENT_MAX_BYTES) {
      return notSaved("over the 20 MB a Telegram bot may download");
    }
    const file = await api.call<{ file_path: string }>("getFile", { file_id: document.fileId });
    if (!file.ok) return notSaved(`getFile failed: ${file.reason}`);
    const downloaded = await api.download(file.result.file_path, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
    if (!downloaded.ok) return notSaved(`download failed: ${downloaded.reason}`);
    let path: string;
    try {
      path = writeNew(message.messageId, safeName(document.name, document.mime), downloaded.result);
    } catch (error) {
      return notSaved(`write failed: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    }
    onStage?.("telegram_document_saved", { bytes: downloaded.result.byteLength, mime: document.mime ?? null });
    return `[file ${facts}, saved at ${path}]`;
  }

  return { save };
}
