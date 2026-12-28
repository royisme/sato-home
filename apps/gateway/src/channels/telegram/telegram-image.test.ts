// The picture path (`channels/telegram/telegram-image.ts`, s-tg-16): the file is fetched by id and downloaded
// by path, a picture too big or of a type the model does not take is refused before anything is
// fetched, and a failed download answers the owner with a fixed line. Over a fake Bot API, so
// nothing leaves the machine and no file is written. Caller: `bun test`.

import { expect, test } from "bun:test";
import type { Telegram } from "./telegram";
import type { ApiResult } from "./telegram-api";
import type { TgMessage } from "./telegram-poll";
import { createTelegramImage } from "./telegram-image";
import { IMAGE_MAX_BYTES } from "../../agent/image-refs";
import { IMAGE_LINES } from "./telegram-lines";

const TOO_BIG_TEXT = IMAGE_LINES.en.tooBig;
const WRONG_TYPE_TEXT = IMAGE_LINES.en.wrongType;
const FAILED_TEXT = IMAGE_LINES.en.fetchFailed;

/** The Bot API as the picture path uses it: the calls and the downloads are recorded. */
const fakeApi = (options: { file?: ApiResult<{ file_path: string }>; download?: ApiResult<Uint8Array> } = {}) => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const downloads: { path: string; timeoutMs: number | undefined }[] = [];
  const api = {
    async call<T>(method: string, params: object): Promise<ApiResult<T>> {
      calls.push({ method, params: params as Record<string, unknown> });
      if (method === "getFile") {
        const answer = options.file ?? {
          ok: true,
          result: { file_id: "f1", file_unique_id: "f1", file_size: 3, file_path: "photos/f1.jpg" },
        };
        return answer as unknown as ApiResult<T>;
      }
      return { ok: true, result: {} as T };
    },
    async download(filePath: string, callOptions?: { timeoutMs?: number }): Promise<ApiResult<Uint8Array>> {
      downloads.push({ path: filePath, timeoutMs: callOptions?.timeoutMs });
      return options.download ?? { ok: true, result: new Uint8Array([1, 2, 3]) };
    },
  };
  return { calls, downloads, api };
};

/** The send client: every line is recorded with the message it is threaded on. */
const fakeTelegram = () => {
  const sends: { text: string; options?: { replyTo?: number; source?: string } }[] = [];
  const telegram: Telegram = {
    send: async (text, options) => {
      sends.push(options === undefined ? { text } : { text, options });
      return { ok: true, messageIds: [1] };
    },
    sendFile: async () => ({ ok: true, messageIds: [1] }),
  };
  return { sends, telegram };
};

/** One picture from the owner's chat, as the poll hands it over. */
const imageMessage = (over: Partial<TgMessage> = {}): TgMessage => ({
  chatId: 42,
  messageId: 77,
  text: undefined,
  image: { fileId: "f1", sizeBytes: 3, mime: "image/jpeg" },
  ...over,
});

test("the picture's bytes and its type come back, fetched by id and downloaded by path", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const image = createTelegramImage({ api: api.api, telegram: telegram.telegram, language: () => "en" });
  const picture = await image.fetchImage(imageMessage());
  expect(picture).toEqual({ data: new Uint8Array([1, 2, 3]), mime: "image/jpeg" });
  // The file is fetched by id and downloaded by path, with a 30 s timeout.
  expect(api.calls).toEqual([{ method: "getFile", params: { file_id: "f1" } }]);
  expect(api.downloads).toEqual([{ path: "photos/f1.jpg", timeoutMs: 30_000 }]);
  // The owner reads nothing but the model's answer: no fixed line went out.
  expect(telegram.sends).toEqual([]);
});

test("a message without a picture fetches nothing and says nothing", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const image = createTelegramImage({ api: api.api, telegram: telegram.telegram, language: () => "en" });
  expect(await image.fetchImage({ chatId: 42, messageId: 77, text: "hi" })).toBeUndefined();
  expect(api.calls).toEqual([]);
  expect(api.downloads).toEqual([]);
  expect(telegram.sends).toEqual([]);
});

test("a picture over 5 MB is refused before anything is fetched", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const image = createTelegramImage({ api: api.api, telegram: telegram.telegram, language: () => "en" });
  const picture = await image.fetchImage(
    imageMessage({ image: { fileId: "f1", sizeBytes: IMAGE_MAX_BYTES + 1, mime: "image/jpeg" } }),
  );
  expect(picture).toBeUndefined();
  expect(api.calls).toEqual([]);
  expect(api.downloads).toEqual([]);
  expect(telegram.sends).toEqual([{ text: TOO_BIG_TEXT, options: { replyTo: 77, source: "image" } }]);
});

test("a type the model does not take is refused before anything is fetched", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const image = createTelegramImage({ api: api.api, telegram: telegram.telegram, language: () => "en" });
  const picture = await image.fetchImage(
    imageMessage({ image: { fileId: "f1", sizeBytes: 3, mime: "image/svg+xml" } }),
  );
  expect(picture).toBeUndefined();
  expect(api.calls).toEqual([]);
  expect(api.downloads).toEqual([]);
  expect(telegram.sends).toEqual([{ text: WRONG_TYPE_TEXT, options: { replyTo: 77, source: "image" } }]);
});

test("a failed download sends the fixed line and stages the reason", async () => {
  const api = fakeApi({ download: { ok: false, status: 404, reason: "HTTP 404: Not Found" } });
  const telegram = fakeTelegram();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const image = createTelegramImage({
    api: api.api,
    telegram: telegram.telegram,
    language: () => "en",
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  expect(await image.fetchImage(imageMessage())).toBeUndefined();
  expect(telegram.sends).toEqual([{ text: FAILED_TEXT, options: { replyTo: 77, source: "image" } }]);
  expect(stages).toEqual([
    { stage: "telegram_image_failed", fields: { reason: "HTTP 404: Not Found" } },
  ]);
});

test("a failed getFile sends the fixed line and stages the reason", async () => {
  const api = fakeApi({ file: { ok: false, status: 400, reason: "HTTP 400: Bad Request" } });
  const telegram = fakeTelegram();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const image = createTelegramImage({
    api: api.api,
    telegram: telegram.telegram,
    language: () => "en",
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  expect(await image.fetchImage(imageMessage())).toBeUndefined();
  expect(api.downloads).toEqual([]);
  expect(telegram.sends).toEqual([{ text: FAILED_TEXT, options: { replyTo: 77, source: "image" } }]);
  expect(stages).toEqual([
    { stage: "telegram_image_failed", fields: { reason: "HTTP 400: Bad Request" } },
  ]);
});

test("a picture whose bytes are over the cap is refused after the download", async () => {
  const api = fakeApi({ download: { ok: true, result: new Uint8Array(IMAGE_MAX_BYTES + 1) } });
  const telegram = fakeTelegram();
  const image = createTelegramImage({ api: api.api, telegram: telegram.telegram, language: () => "en" });
  expect(await image.fetchImage(imageMessage({ image: { fileId: "f1", mime: "image/jpeg" } }))).toBeUndefined();
  expect(telegram.sends).toEqual([{ text: TOO_BIG_TEXT, options: { replyTo: 77, source: "image" } }]);
});
