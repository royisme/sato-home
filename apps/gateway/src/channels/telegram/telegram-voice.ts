// The owner's voice note in (s-tg-6, docs/telegram-design.md "Voice"): Telegram's `voice` file is
// fetched, decoded to PCM16 mono 16 kHz and sent as one whole recording to `Speech.transcribe`, the
// batch entry (d-tgvoice-2); the page's streaming session is not opened for a note that was recorded
// and sent as a whole. The bytes stay in memory — never a file — and the owner reads a line from
// this module only when there is no transcript: a fixed line for an empty transcript or a failure,
// never the model's (d-tgecho-1).
//
// A voice note never approves anything (RULES): the transcript is data for the conversation, so it
// never reaches `interceptFinal`, the oral approval window or `controller.answer`.
//
// Callers: `channels/telegram/telegram-channel.ts` and the tests.

import type { Transcript } from "../../voice/stt";
import type { Lang } from "../../voice/host-lines";
import type { SendTopic, Telegram } from "./telegram";
import type { createTelegramApi } from "./telegram-api";
import { VOICE_LINES } from "./telegram-lines";
import type { TgMessage } from "./telegram-poll";

/** The samples per second of the PCM the decoder gives: the stage line counts a thousandth of it. */
const SAMPLE_RATE = 16000;

/** The download may take this long before it is a failure. */
const DOWNLOAD_TIMEOUT_MS = 30_000;

export type TelegramVoiceDeps = {
  /** The Bot API client: `getFile` for the path, `download` for the bytes. */
  api: Pick<ReturnType<typeof createTelegramApi>, "call" | "download">;
  telegram: Telegram;
  /** The note's bytes to PCM16 mono 16 kHz; a throw is a decode failure. */
  decode(bytes: Uint8Array): Promise<Int16Array>;
  /** `Speech.transcribe`: the whole note at once, a batch entry, never the page's stream. */
  transcribe(pcm: Int16Array): Promise<Transcript>;
  /** The language of the fixed lines: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export type TelegramVoice = {
  /**
   * One voice note: the transcript, or undefined when the owner was already answered with a
   * fixed line (the empty transcript or a failure). Every line goes into the note's `topic` (k-tgtopic-1).
   */
  transcribe(message: TgMessage, topic?: SendTopic): Promise<string | undefined>;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createTelegramVoice(deps: TelegramVoiceDeps): TelegramVoice {
  const { api, telegram } = deps;
  const onStage = deps.onStage;

  async function transcribe(message: TgMessage, topic?: SendTopic): Promise<string | undefined> {
    /** One fixed line, threaded on the owner's note, in its topic. */
    const say = (text: string): Promise<unknown> =>
      telegram.send(text, { replyTo: message.messageId, source: "voice_note", ...(topic === undefined ? {} : { topic }) });
    /** A failure: the fixed line, and the stage that says why. */
    const fail = async (reason: string): Promise<void> => {
      onStage?.("telegram_voice_failed", { reason });
      await say(VOICE_LINES[deps.language()].failed);
    };
    const voice = message.voice;
    if (voice === undefined) return undefined;
    const file = await api.call<{ file_path: string }>("getFile", { file_id: voice.fileId });
    if (!file.ok) {
      await fail(file.reason);
      return undefined;
    }
    const downloaded = await api.download(file.result.file_path, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
    if (!downloaded.ok) {
      await fail(downloaded.reason);
      return undefined;
    }
    let pcm: Int16Array;
    try {
      pcm = await deps.decode(downloaded.result);
    } catch (error) {
      await fail(messageOf(error));
      return undefined;
    }
    // What the decoder gave, so a run whose stage line is far from the note's `duration` (or whose
    // peak is near silence) names a decode fault, not a provider one.
    onStage?.("telegram_voice_pcm", {
      duration_s: voice.durationS,
      pcm_ms: (pcm.length / SAMPLE_RATE) * 1000,
      peak: pcm.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0),
    });
    let transcript: Transcript;
    try {
      transcript = await deps.transcribe(pcm);
    } catch (error) {
      await fail(messageOf(error));
      return undefined;
    }
    if ("empty" in transcript) {
      await say(VOICE_LINES[deps.language()].empty);
      return undefined;
    }
    // The transcript goes to the conversation only; it is not sent back to the owner (d-tgecho-1).
    return transcript.text;
  }

  return { transcribe };
}
