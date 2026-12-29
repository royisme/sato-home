// Batch transcription of a whole recording (d-tgvoice-2): ask the provider picked for this
// recording first, then the other on failure (d-sttpick-2). Without an ElevenLabs key only Gemini
// runs. No socket or final wait: those belong to the live turn.
// Caller: `voice/speech.ts`. Tests pass a pick reader, fake fetch and stage sink.

import type { VoicePair } from "../config/model-lists";
import { redact, type SttCallbacks, type Transcript } from "./stt";
import { transcribeElevenLabs } from "./stt-elevenlabs-live";
import { transcribeCohereLocal } from "./stt-local-cohere";

/** The newest Gemini model on the owner's key that answers this `generateContent` request (checked 2026-11-13, d-sttfirst-1). */
const BATCH_GEMINI_MODEL = "gemini-3.8-flash";
/** The key goes in a header, never the URL. */
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${BATCH_GEMINI_MODEL}:generateContent`;
/** Samples per millisecond of the 16 kHz PCM the decoder gives: `spokenMs` and `audio_ms` count by it. */
const SAMPLES_PER_MS = 16;
/** One request carries the whole note; the note itself is at most 120 s (`telegram-voice.ts`). */
const BATCH_TIMEOUT_MS = 30_000;
/** The fixed speech-to-text request: the host reads no words and never sees it as content. */
const TRANSCRIBE_PROMPT =
  "Transcribe the speech in this audio word for word, in the language it is spoken in. Reply with the transcript only. If there is no speech, reply with nothing.";

/** The parts the transcript is read from; any other shape is the empty transcript (D11). */
type GeminiAnswer = { candidates?: { content?: { parts?: { text?: string }[] } }[] };

/** A RIFF/WAVE file of the samples: PCM format 1, 1 channel, 16000 Hz, 16 bits, little-endian. */
export function wav(pcm: Int16Array): Uint8Array {
  const dataBytes = pcm.length * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  bytes.set(Buffer.from("RIFF"), 0);
  view.setUint32(4, 36 + dataBytes, true); // every byte after this field
  bytes.set(Buffer.from("WAVEfmt "), 8); // the two chunk tags that follow it
  view.setUint32(16, 16, true); // the format chunk, 16 bytes: PCM, one channel, 16 kHz,
  view.setUint16(20, 1, true); // 32000 bytes a second, 2 bytes a frame, 16 bits
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 16_000 * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(Buffer.from("data"), 36);
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i], true);
  return bytes;
}

/** The kept frames as one buffer, in the order they were spoken. */
export const joinFrames = (frames: Int16Array[]): Int16Array => {
  const joined = new Int16Array(frames.reduce((total, frame) => total + frame.length, 0));
  let offset = 0;
  for (const frame of frames) {
    joined.set(frame, offset);
    offset += frame.length;
  }
  return joined;
};

/** One Gemini batch request for the whole note; the transcript, or "" when it heard no words. */
export async function transcribeGemini(
  pcm: Int16Array,
  apiKey: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const data = Buffer.from(wav(pcm)).toString("base64"); // 120 s is 5.1 MB, under the 20 MB cap
  const response = await fetchImpl(GEMINI_URL, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{
        role: "user",
        parts: [{ text: TRANSCRIBE_PROMPT }, { inlineData: { mimeType: "audio/wav", data } }],
      }],
    }),
    signal,
  });
  if (!response.ok) {
    // The body can echo the key back: it is scrubbed before it reaches an error a log may keep (D6).
    const detail = redact((await response.text()).slice(0, 400), apiKey);
    throw new Error(`gemini stt failed: ${response.status} ${detail}`);
  }
  // A body read that fails (timeout, dropped, abort) throws; only an unparsable payload is no words (D11).
  const body = await response.text();
  try {
    const payload = JSON.parse(body) as GeminiAnswer;
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    return parts.map((part) => part.text ?? "").join("").trim();
  } catch {
    return "";
  }
}

/** Read the current pick when a whole recording arrives, not when the service starts. */
export function batchStt(options: {
  geminiKey: string;
  elevenLabsKey?: string;
  readStt: () => VoicePair["stt"];
  /** The stage sink of `createSpeech`'s caller: one `stt_batch` line per provider tried. */
  onStage?: SttCallbacks["onStage"];
  fetchImpl?: typeof fetch;
}): (pcm: Int16Array) => Promise<Transcript> {
  const request = options.fetchImpl ?? fetch;
  const elevenLabsKey = options.elevenLabsKey;
  return async (pcm) => {
    const picked = options.readStt().provider;
    const googleFirst = picked === "google" || picked === "cohere-local";
    const audioMs = pcm.length / SAMPLES_PER_MS;
    const ask = async (
      provider: "gemini" | "elevenlabs" | "cohere-local",
      key: string,
      call: (signal: AbortSignal) => Promise<string>,
    ): Promise<Transcript> => {
      const startedAt = Date.now();
      const signal = AbortSignal.timeout(BATCH_TIMEOUT_MS);
      const stage = (ok: boolean, message?: string): void =>
        options.onStage?.("stt_batch", {
          provider, ok, ms: Date.now() - startedAt, audio_ms: Math.round(audioMs),
          ...(message === undefined ? {} : { message }),
        });
      try {
        const text = await call(signal);
        if (signal.aborted) throw signal.reason; // the deadline cut its body read: a failure, never silence
        // A clean empty is silence, echo or noise: it is dropped and never retried (k-sttfb-1).
        stage(text !== "", text === "" ? "empty transcript" : undefined);
        return text === "" ? { empty: "dropped", spokenMs: audioMs } : { text };
      } catch (error) {
        stage(false, redact(error instanceof Error ? error.message : String(error), key));
        throw error;
      }
    };
    const askGemini = (): Promise<Transcript> =>
      ask("gemini", options.geminiKey, (signal) => transcribeGemini(pcm, options.geminiKey, signal, request));
    // The local Cohere service first when picked; a failure goes on to the cloud order below.
    if (picked === "cohere-local") {
      try {
        return await ask("cohere-local", "", (signal) => transcribeCohereLocal(pcm, signal, request));
      } catch {
        // its stage line carries the reason
      }
    }
    // No key or an empty one: Gemini is asked alone, as before the order changed (d-sttfirst-1).
    if (elevenLabsKey === undefined || elevenLabsKey === "") return askGemini();
    const askElevenLabs = (): Promise<Transcript> =>
      ask("elevenlabs", elevenLabsKey, (signal) => transcribeElevenLabs(pcm, elevenLabsKey, signal, request));
    try {
      return await (googleFirst ? askGemini() : askElevenLabs());
    } catch {
      return googleFirst ? askElevenLabs() : askGemini();
    }
  };
}
