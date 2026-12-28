// Streaming TTS: Fish Audio, one HTTP call per sentence. Returns raw PCM16 mono 16 kHz.
// Docs: https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech
// POST https://api.fish.audio/v1/tts, model in the `model` header, JSON body
// {text, format:"pcm", sample_rate}. Answer: audio/pcm, streamed.
// Model ids from the docs: s1 (deprecated), s2-pro, s2.1-pro, s2.1-pro-free, drama-3.
// s2.1-pro answers 402 on this account ("Insufficient API credit for this model"), so config
// pins the free model s2.1-pro-free, the same family (s2.1-pro).

import { config } from "../config";

export const FISH_URL = "https://api.fish.audio/v1/tts";

/**
 * The default public voice; without a reference id Fish picks a different voice per request.
 * `FISH_AUDIO_VOICE_ID` overrides it per call (`SynthesizeOptions.voiceId`), this stays the fallback.
 */
export const FISH_REFERENCE_ID = "6bc2c46f2f5d461b9a16d9b569d665ac";

export type SynthesizeOptions = {
  /** `FISH_AUDIO_API_KEY` from the env allowlist; the caller reads it, this module never does. */
  apiKey: string;
  /**
   * The endpoint; the default is `FISH_URL`. omnivoice takes the same request, only the address changes (k-tts-1).
   * A given address is called without following redirects, so the bearer key never reaches another host
   * (k-omnivoice-url-1); a redirect answers not ok and throws like any failed call.
   */
  url?: string;
  /** Pinned model; defaults to the one in config. */
  model?: string;
  /** The voice to speak in (`FISH_AUDIO_VOICE_ID`); absent, `FISH_REFERENCE_ID` is the voice. */
  voiceId?: string;
  /** Tests pass a fake; the server uses fetch. */
  fetchImpl?: typeof fetch;
};

/** Stream PCM16 mono 16 kHz chunks for one sentence. */
export async function* synthesize(
  text: string,
  signal: AbortSignal,
  options: SynthesizeOptions,
): AsyncGenerator<Uint8Array> {
  const send = options.fetchImpl ?? fetch;
  const response = await send(options.url ?? FISH_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      model: options.model ?? config.providers.tts.model,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text,
      format: "pcm",
      sample_rate: 16000,
      reference_id: options.voiceId ?? FISH_REFERENCE_ID,
    }),
    ...(options.url === undefined ? {} : { redirect: "manual" as const }),
    signal,
  });

  if (!response.ok || !response.body) {
    const detail = (await response.text()).slice(0, 400);
    throw new Error(`fish tts failed: ${response.status} ${detail}`);
  }

  const reader = response.body.getReader();
  // Network chunks can end in the middle of a 16-bit sample. Keep the odd byte and put it in front of
  // the next chunk, so every chunk we forward holds whole samples (an odd chunk shifts all later
  // samples by one byte, which plays as loud crackle).
  let carry: Uint8Array | undefined;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    let bytes = value;
    if (carry) {
      bytes = new Uint8Array(carry.byteLength + value.byteLength);
      bytes.set(carry, 0);
      bytes.set(value, carry.byteLength);
      carry = undefined;
    }
    if (bytes.byteLength % 2 === 1) {
      carry = bytes.slice(bytes.byteLength - 1);
      bytes = bytes.subarray(0, bytes.byteLength - 1);
    }
    if (bytes.byteLength > 0) yield bytes;
  }
}
