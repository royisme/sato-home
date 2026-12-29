// Speech, the service a channel uses (docs/architecture.md section 2a, Channels row): the streaming
// STT and the TTS factories built once from the voice keys, plus the batch transcription of a whole
// recording (d-tgvoice-2), whose last 20 recordings `stt-recordings.ts` keeps when `run.ts` passes
// the directory (k-sttrec-1). Not a channel: the page's voice loop streams every spoken turn through
// `stt`, and Telegram sends its finished voice notes to `transcribe` (d-peers-1).
//
// Callers: `run.ts`, which builds it once and hands the same value to both channels. A test passes a
// fake `Speech` to `startVoiceLoop` and `startTelegramChannel` instead.

import { config } from "../config";
import { STT_MODELS } from "../config/model-lists";
import type { Stage } from "../ops/log";
import type { SttCallbacks, SttTurnLike, Transcript } from "./stt";
import { ELEVENLABS_STT_LIVE_MODEL, STT_BATCH_MODEL_ID } from "./stt-elevenlabs-live";
import { sttFactory } from "./stt-fallback";
import { batchStt } from "./stt-batch";
import { keepRecordings } from "./stt-recordings";
import { createTts, createTtsStream } from "./tts-provider";

/**
 * `stt` is the streaming session of a live turn, `transcribe` the batch entry for a whole
 * recording (a Telegram voice note), `tts` one stream per spoken sentence, and `ttsStream` a
 * bidirectional streaming-input synthesis session over incremental LLM text.
 */
export type Speech = {
  stt(callbacks: SttCallbacks): SttTurnLike;
  transcribe(pcm: Int16Array): Promise<Transcript>;
  tts(text: string, signal: AbortSignal, firstChunkMs?: number): AsyncIterable<Uint8Array>;
  ttsStream?(texts: AsyncIterable<string>, signal: AbortSignal, firstChunkMs?: number): AsyncIterable<Uint8Array>;
};

/** What `createSpeech` and `run` say when a voice key is missing: the names, never a value. */
export const KEYS_REQUIRED = "GEMINI_API_KEY and FISH_AUDIO_API_KEY must be set";

/**
 * The voice keys: the two of `KEYS_REQUIRED` are required, and `FISH_AUDIO_VOICE_ID` picks the voice
 * when it is set and not empty. `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID` belong to the other
 * speech synthesis provider (s-voice-1), `OMNIVOICE_API_KEY` and `OMNIVOICE_URL` to the owner's own TTS service (k-tts-1,
 * k-omnivoice-url-1).
 */
export type SpeechEnv = Partial<Record<
  "GEMINI_API_KEY" | "FISH_AUDIO_API_KEY" | "FISH_AUDIO_VOICE_ID" | "ELEVENLABS_API_KEY" | "ELEVENLABS_VOICE_ID" | "OMNIVOICE_API_KEY" | "OMNIVOICE_URL",
  string
>>;

/**
 * The order each speech-to-text path asks its providers in, first to last; the next is asked only when one fails
 * (k-sttfb-1, d-sttfirst-1). The `/model` STT layer shows it when both providers are keyed (d-sttpick-2);
 * `stt-batch.test.ts` and `stt-fallback.test.ts` pin it to the order the functions really use, so change both together.
 */
export function sttOrder(provider: string): { transcribe: readonly string[]; stt: readonly string[] } {
  if (provider === "cohere-local") return { transcribe: ["CohereLocal", "Gemini", "ElevenLabs"], stt: ["CohereLocal", "Gemini"] };
  const order = provider === "google" ? ["Gemini", "ElevenLabs"] : ["ElevenLabs", "Gemini"];
  return { transcribe: order, stt: order };
}

/**
 * The order line with each step's model (k-localname-1): the same constants, live batch setting,
 * picked live model and ElevenLabs availability (`hasElevenLabsKey`) the requests use, so `/model`
 * names what is actually asked. CohereLocal has no model here; its main screen line carries the
 * loaded name.
 */
export function sttOrderModels(
  pick: { provider: string; model: string },
  elevenLabsAvailable: boolean,
): { transcribe: readonly string[]; stt: readonly string[] } {
  const geminiBatch = `Gemini (${config.providers.sttBatchModel})`;
  const elevenBatch = `ElevenLabs (${STT_BATCH_MODEL_ID})`;
  if (pick.provider === "cohere-local") {
    return {
      transcribe: elevenLabsAvailable ? ["CohereLocal", geminiBatch, elevenBatch] : ["CohereLocal", geminiBatch],
      stt: ["CohereLocal", geminiBatch],
    };
  }
  if (pick.provider === "google") {
    return elevenLabsAvailable
      ? { transcribe: [geminiBatch, elevenBatch], stt: [`Gemini (${pick.model})`, elevenBatch] }
      : { transcribe: [geminiBatch], stt: [`Gemini (${pick.model})`] };
  }
  return elevenLabsAvailable
    ? { transcribe: [elevenBatch, geminiBatch], stt: [`ElevenLabs (${ELEVENLABS_STT_LIVE_MODEL})`, geminiBatch] }
    : { transcribe: [geminiBatch], stt: [`Gemini (${STT_MODELS[1].model})`] };
}

/**
 * The speech service from the keys; throws `KEYS_REQUIRED` when a required one is missing.
 * `recordingsDir` only turns the recording tap of k-sttrec-1 on: a test that passes no directory
 * writes nothing to any home.
 */
export function createSpeech(
  env: SpeechEnv,
  onStage: Stage,
  options?: { recordingsDir?: string },
): Speech {
  const geminiKey = env.GEMINI_API_KEY;
  const fishKey = env.FISH_AUDIO_API_KEY;
  // An empty value is the same as an absent one: the owner unset the voice, so the default stands.
  const voiceId =
    env.FISH_AUDIO_VOICE_ID === undefined || env.FISH_AUDIO_VOICE_ID === ""
      ? undefined
      : env.FISH_AUDIO_VOICE_ID;
  // The other speech synthesis provider (s-voice-1): its key and voice are optional, because the
  // config names the provider that speaks.
  const elevenLabsKey = env.ELEVENLABS_API_KEY;
  const elevenLabsVoiceId =
    env.ELEVENLABS_VOICE_ID === undefined || env.ELEVENLABS_VOICE_ID === ""
      ? undefined
      : env.ELEVENLABS_VOICE_ID;
  if (geminiKey === undefined || fishKey === undefined) {
    throw new Error(KEYS_REQUIRED);
  }
  const readStt = () => config.providers.stt;
  const batch = batchStt({
    geminiKey,
    ...(elevenLabsKey === undefined ? {} : { elevenLabsKey }),
    readStt,
    onStage,
  });
  return {
    stt: sttFactory(geminiKey, elevenLabsKey, readStt),
    // A note is never streamed (d-tgvoice-2); with a directory, the recording tap keeps the newest 20 (k-sttrec-1).
    transcribe: options?.recordingsDir === undefined
      ? batch
      : keepRecordings(batch, { dir: options.recordingsDir, onStage }),
    tts: createTts({
      fishApiKey: fishKey,
      omnivoiceApiKey: env.OMNIVOICE_API_KEY,
      omnivoiceUrl: env.OMNIVOICE_URL,
      onStage,
      ...(voiceId === undefined ? {} : { fishVoiceId: voiceId }),
      ...(elevenLabsKey === undefined ? {} : { elevenLabsApiKey: elevenLabsKey }),
      ...(elevenLabsVoiceId === undefined ? {} : { elevenLabsVoiceId }),
    }),
    ttsStream: createTtsStream({
      fishApiKey: fishKey,
      omnivoiceApiKey: env.OMNIVOICE_API_KEY,
      omnivoiceUrl: env.OMNIVOICE_URL,
      onStage,
      ...(voiceId === undefined ? {} : { fishVoiceId: voiceId }),
      ...(elevenLabsKey === undefined ? {} : { elevenLabsApiKey: elevenLabsKey }),
      ...(elevenLabsVoiceId === undefined ? {} : { elevenLabsVoiceId }),
    }),
  };
}
