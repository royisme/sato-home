// Streaming TTS: ElevenLabs, one HTTP call per sentence. Returns raw PCM16 mono 16 kHz.
// Docs: https://elevenlabs.io/docs/api-reference/text-to-speech/convert
// POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream?output_format=pcm_16000,
// header `xi-api-key`, JSON body {text, model_id, language_code?}: `language_code` is the docs' "Language code (ISO 639-1) used to enforce a language for the model and text normalization".
// The model comes from the config (`providers.tts.model`), so the owner pins it.

import { config } from "../config";

/** The owner's voice; `ELEVENLABS_VOICE_ID` overrides it per call (`SynthesizeOptions.voiceId`). */
export const ELEVENLABS_VOICE_ID = "Ygwl52FwQh1BYfOMzzPl";

/**
 * The model spoken with when the config still carries another provider's model (s-model-1): switching
 * `providers.tts.provider` to elevenlabs while `providers.tts.model` stays the Fish default would
 * otherwise send `s2.1-pro-free` and take a 400.
 */
export const ELEVENLABS_DEFAULT_MODEL = "eleven_flash_v2_5";

/** ElevenLabs ids start with `eleven_` (eleven_flash_v2_5, eleven_multilingual_v2, eleven_v3, eleven_v4_turbo). */
export const isElevenLabsModel = (model: string): boolean => model.startsWith("eleven_");

/** The model id ElevenLabs speaks with: an explicit override, else the configured ElevenLabs id, else the default. */
export const resolveElevenLabsModel = (configured = config.providers.tts.model, override?: string): string =>
  override ?? (isElevenLabsModel(configured) ? configured : ELEVENLABS_DEFAULT_MODEL);

/**
 * ElevenLabs documents inline square-bracket audio tags for Eleven v3 and newer (v3, v4, ...).
 * Must not match v2 / v2.5 models (`eleven_flash_v2_5`, `eleven_multilingual_v2`) or stray suffixes (`eleven_v3beta`).
 */
const AUDIO_TAG_MODEL = /^eleven_v([3-9]|[1-9]\d+)(?:$|_)/;

/** Whether this ElevenLabs model natively voices inline square-bracket audio tags. */
export const elevenLabsSupportsAudioTags = (model: string): boolean => AUDIO_TAG_MODEL.test(model);

// A script the model detects better than any rule of ours (k-ttslang-1); must not match Han or CJK
// punctuation, so a Chinese sentence still gets "zh" and "123。" still gets none.
const DETECTED_SCRIPT = /\p{Script=Hangul}|\p{Script=Hiragana}|\p{Script=Katakana}/u;
// Han ideographs mean Chinese; must not match CJK punctuation (。、), which is no language.
const HAN_SCRIPT = /\p{Script=Han}/u;
// Latin letters mean English; must not match digits or punctuation, so "123" is not "en".
const LATIN_SCRIPT = /\p{Script=Latin}/u;

/**
 * The language of one sentence's own text (k-ttslang-1): any Hangul, Hiragana or Katakana gives
 * `undefined` (the model detects it); else any Han character gives "zh"; else any Latin letter
 * gives "en"; else `undefined`. Deterministic, no model: the sentence's own text is the one fact
 * that is always right, where the owner's last language is not (a reply may mix, and a Japanese
 * sentence holds Han too).
 */
export function sentenceLanguage(text: string): "zh" | "en" | undefined {
  if (DETECTED_SCRIPT.test(text)) return undefined;
  if (HAN_SCRIPT.test(text)) return "zh";
  if (LATIN_SCRIPT.test(text)) return "en";
  return undefined;
}

/** The stream endpoint of one voice: PCM16 mono 16 kHz, the format the page plays. */
export const elevenLabsUrl = (voiceId: string): string =>
  `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=pcm_16000`;

export type SynthesizeOptions = {
  /** `ELEVENLABS_API_KEY` from the env allowlist; the caller reads it, this module never does. */
  apiKey: string;
  /** Pinned model; defaults to the one in the config. */
  model?: string;
  /** The voice to speak in (`ELEVENLABS_VOICE_ID`); absent, `ELEVENLABS_VOICE_ID` is the voice. */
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
  // The config's model is the pinned one; another provider's id (a Fish model after a provider
  // switch) is not an ElevenLabs model, so the ElevenLabs default speaks instead of a 400.
  const model = resolveElevenLabsModel(config.providers.tts.model, options.model);
  // The docs do not support `language_code` on multilingual_v2, and a sentence without a language
  // keeps the body as it was.
  const language = model.startsWith("eleven_multilingual_v2") ? undefined : sentenceLanguage(text);
  const response = await send(elevenLabsUrl(options.voiceId ?? ELEVENLABS_VOICE_ID), {
    method: "POST",
    headers: {
      "xi-api-key": options.apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text,
      model_id: model,
      ...(language === undefined ? {} : { language_code: language }),
    }),
    signal,
  });

  if (!response.ok || !response.body) {
    const detail = (await response.text()).slice(0, 400);
    throw new Error(`elevenlabs tts failed: ${response.status} ${detail}`);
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
