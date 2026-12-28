// The voice note path (`channels/telegram/telegram-voice.ts`, s-tg-6, d-tgvoice-2): the note's bytes
// are fetched, decoded and sent as one whole recording to the batch transcription, the transcript is
// handed back to the caller and nothing is sent to the owner, and every refusal or failure answers
// the owner with a fixed line, in the note's topic when it has one, and no model call. Over fakes for the api, the decoder and the
// transcriber, so nothing leaves the machine and no file is written. Caller: `bun test`.

import { expect, test } from "bun:test";
import type { Transcript } from "../../voice/stt";
import type { SendTopic, Telegram } from "./telegram";
import type { ApiResult } from "./telegram-api";
import type { TgMessage } from "./telegram-poll";
import { createTelegramVoice } from "./telegram-voice";
import { VOICE_LINES } from "./telegram-lines";

const FAILED_TEXT = VOICE_LINES.en.failed;
const EMPTY_TEXT = VOICE_LINES.en.empty;
/** The topic a note was sent in (k-tgtopic-1): the module's fixed lines go back into it. */
const TOPIC: SendTopic = { conv: "thread:法语", id: 10 };

type FileAnswer = ApiResult<{
  file_id: string;
  file_unique_id: string;
  file_size: number;
  file_path: string;
}>;

/** The Bot API as the voice path uses it: the calls and the downloads are recorded. */
const fakeApi = (options: { file?: FileAnswer; download?: ApiResult<Uint8Array> } = {}) => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const downloads: { path: string; timeoutMs: number | undefined }[] = [];
  const api = {
    async call<T>(method: string, params: object): Promise<ApiResult<T>> {
      calls.push({ method, params: params as Record<string, unknown> });
      if (method === "getFile") {
        const answer = options.file ?? {
          ok: true,
          result: { file_id: "f1", file_unique_id: "f1", file_size: 3, file_path: "voice/f1.oga" },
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
  const sends: { text: string; options?: { replyTo?: number; source?: string; topic?: SendTopic } }[] = [];
  const telegram: Telegram = {
    send: async (text, options) => {
      sends.push(options === undefined ? { text } : { text, options });
      return { ok: true, messageIds: [1] };
    },
    sendFile: async () => ({ ok: true, messageIds: [1] }),
  };
  return { sends, telegram };
};

/** One batch transcription: every PCM it was given, and the transcript or the error it answers with. */
const fakeTranscribe = (script: { transcript?: Transcript; throws?: Error } = {}) => {
  const taken: Int16Array[] = [];
  return {
    taken,
    async transcribe(pcm: Int16Array): Promise<Transcript> {
      taken.push(pcm);
      if (script.throws !== undefined) throw script.throws;
      return script.transcript ?? { text: "可以" };
    },
  };
};

/** One voice note from the owner's chat, as the poll hands it over. */
const voiceMessage = (over: Partial<TgMessage> = {}): TgMessage => ({
  chatId: 42,
  messageId: 77,
  text: undefined,
  voice: { fileId: "f1", durationS: 3, sizeBytes: 100 },
  ...over,
});

test("the whole decoded PCM is transcribed once, in one call", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const transcribe = fakeTranscribe();
  const voice = createTelegramVoice({
    api: api.api,
    telegram: telegram.telegram,
    decode: async () => new Int16Array(16000),
    transcribe: transcribe.transcribe,
    language: () => "en",
  });
  const transcript = await voice.transcribe(voiceMessage());
  expect(transcript).toBe("可以");
  // One second of PCM goes in whole: no frames, no stream.
  expect(transcribe.taken).toHaveLength(1);
  expect(transcribe.taken[0]!.length).toBe(16000);
  // The file is fetched by id and downloaded by path, with a 30 s timeout.
  expect(api.calls).toEqual([{ method: "getFile", params: { file_id: "f1" } }]);
  expect(api.downloads).toEqual([{ path: "voice/f1.oga", timeoutMs: 30_000 }]);
});

test("telegram_voice_pcm carries the note's duration, the PCM's milliseconds and its peak", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const pcm = new Int16Array(16000);
  pcm[10] = -3210;
  pcm[11] = 1234;
  const voice = createTelegramVoice({
    api: api.api,
    telegram: telegram.telegram,
    decode: async () => pcm,
    transcribe: fakeTranscribe().transcribe,
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
    language: () => "en",
  });
  expect(await voice.transcribe(voiceMessage())).toBe("可以");
  // The note says 3 s, the decoder gave 1 s of samples, and the loudest sample is 3210.
  expect(stages).toEqual([
    { stage: "telegram_voice_pcm", fields: { duration_s: 3, pcm_ms: 1000, peak: 3210 } },
  ]);
});

test("the transcript is handed back to the caller and nothing is sent to the owner (d-tgecho-1)", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const voice = createTelegramVoice({
    api: api.api,
    telegram: telegram.telegram,
    decode: async () => new Int16Array(16000),
    transcribe: fakeTranscribe().transcribe,
    language: () => "en",
  });
  const transcript = await voice.transcribe(voiceMessage());
  expect(transcript).toBe("可以");
  expect(telegram.sends).toEqual([]);
});

test("an empty transcript sends the fixed line and returns nothing", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const voice = createTelegramVoice({
    api: api.api,
    telegram: telegram.telegram,
    decode: async () => new Int16Array(16000),
    transcribe: fakeTranscribe({ transcript: { empty: "dropped", spokenMs: 1000 } }).transcribe,
    language: () => "en",
  });
  expect(await voice.transcribe(voiceMessage())).toBeUndefined();
  expect(telegram.sends).toEqual([{ text: EMPTY_TEXT, options: { replyTo: 77, source: "voice_note" } }]);
});

test("a failed download sends the fixed line and stages the reason", async () => {
  const api = fakeApi({ download: { ok: false, status: 404, reason: "HTTP 404: Not Found" } });
  const telegram = fakeTelegram();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const voice = createTelegramVoice({
    api: api.api,
    telegram: telegram.telegram,
    decode: async () => new Int16Array(16000),
    transcribe: fakeTranscribe().transcribe,
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
    language: () => "en",
  });
  expect(await voice.transcribe(voiceMessage())).toBeUndefined();
  expect(telegram.sends).toEqual([{ text: FAILED_TEXT, options: { replyTo: 77, source: "voice_note" } }]);
  expect(stages).toEqual([
    { stage: "telegram_voice_failed", fields: { reason: "HTTP 404: Not Found" } },
  ]);
});

test("a throwing decode sends the fixed line and stages the reason", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const voice = createTelegramVoice({
    api: api.api,
    telegram: telegram.telegram,
    decode: async () => {
      throw new Error("ffmpeg exited 1: Invalid data found");
    },
    transcribe: fakeTranscribe().transcribe,
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
    language: () => "en",
  });
  expect(await voice.transcribe(voiceMessage())).toBeUndefined();
  expect(telegram.sends).toEqual([{ text: FAILED_TEXT, options: { replyTo: 77, source: "voice_note" } }]);
  expect(stages).toEqual([
    { stage: "telegram_voice_failed", fields: { reason: "ffmpeg exited 1: Invalid data found" } },
  ]);
});

test("a throwing transcribe sends the fixed line and stages the reason", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const voice = createTelegramVoice({
    api: api.api,
    telegram: telegram.telegram,
    decode: async () => new Int16Array(16000),
    transcribe: fakeTranscribe({ throws: new Error("gemini stt failed: 500 upstream") }).transcribe,
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
    language: () => "en",
  });
  expect(await voice.transcribe(voiceMessage())).toBeUndefined();
  expect(telegram.sends).toEqual([{ text: FAILED_TEXT, options: { replyTo: 77, source: "voice_note" } }]);
  expect(stages).toEqual([
    { stage: "telegram_voice_pcm", fields: { duration_s: 3, pcm_ms: 1000, peak: 0 } },
    { stage: "telegram_voice_failed", fields: { reason: "gemini stt failed: 500 upstream" } },
  ]);
});

test("an empty transcript's fixed line goes into the note's topic (d-tgecho-2)", async () => {
  const api = fakeApi();
  const telegram = fakeTelegram();
  const voice = createTelegramVoice({
    api: api.api,
    telegram: telegram.telegram,
    decode: async () => new Int16Array(16000),
    transcribe: fakeTranscribe({ transcript: { empty: "dropped", spokenMs: 1000 } }).transcribe,
    language: () => "en",
  });
  expect(await voice.transcribe(voiceMessage(), TOPIC)).toBeUndefined();
  expect(telegram.sends).toEqual([{ text: EMPTY_TEXT, options: { replyTo: 77, source: "voice_note", topic: TOPIC } }]);
});

test("a failure's fixed line goes into the note's topic (d-tgecho-2)", async () => {
  const api = fakeApi({ download: { ok: false, status: 404, reason: "HTTP 404: Not Found" } });
  const telegram = fakeTelegram();
  const voice = createTelegramVoice({
    api: api.api,
    telegram: telegram.telegram,
    decode: async () => new Int16Array(16000),
    transcribe: fakeTranscribe().transcribe,
    language: () => "en",
  });
  expect(await voice.transcribe(voiceMessage(), TOPIC)).toBeUndefined();
  expect(telegram.sends).toEqual([{ text: FAILED_TEXT, options: { replyTo: 77, source: "voice_note", topic: TOPIC } }]);
});
