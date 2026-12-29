// The one TTS seam (s-voice-1): `(text, signal) => AsyncGenerator<Uint8Array>`. Fish, ElevenLabs
// and the owner's omnivoice sit behind it in one fixed chain (k-tts-2): the config names the first
// step, and a sentence that step cannot start is spoken by the next one in the chain. So the /model
// TTS layer switches the first choice without a restart, and the steps under it are fixed: no
// config field, no env key. The keys come from the env allowlist through the caller: this module
// never reads or prints one. Each step voices its own inline tags only, so a step is given the
// sentence without the tags it does not voice, and the card line names the same tags: each engine's
// facts are one declaration in `SPEECH_ENGINES`, the one source of the line and of the removal
// (k-voicetag-1, k-speechv4-1).
// A caller may give a first-chunk deadline: a step with a next step that sends no audio in that long
// is passed over like a failed one; the last step has none (d-voiceflush-1).

import { config } from "../config";
import { VOICE_PAIRS } from "../config/model-lists";
import { splitSentences } from "./speakable";
import type { OpenHeaderSocket } from "./stt-elevenlabs-live";
import { elevenLabsSupportsAudioTags, resolveElevenLabsModel, synthesize as synthesizeElevenLabs } from "./tts-elevenlabs";
import { synthesizeStream } from "./tts-elevenlabs-stream";
import { synthesizeBreezeLocal } from "./tts-local-breeze";
import { parseOmnivoiceUrl } from "./tts-omnivoice";
import { synthesize as synthesizeFish } from "./tts";

/** The seam both providers sit behind. */
export type TtsSynthesizer = (text: string, signal: AbortSignal, firstChunkMs?: number) => AsyncGenerator<Uint8Array>;

/** Streaming-input TTS seam: pushes incremental text chunks and yields PCM16 mono 16 kHz chunks. */
export type TtsStreamSynthesizer = (texts: AsyncIterable<string>, signal: AbortSignal, firstChunkMs?: number) => AsyncIterable<Uint8Array>;

/** What the seam needs from the env: the two provider keys and their voice ids. */
export type TtsOptions = {
  /** The Fish key; the Fish path is the default one. */
  fishApiKey: string;
  /** The Fish voice id; absent, the Fish default voice speaks. */
  fishVoiceId?: string;
  /** The ElevenLabs key; absent, the ElevenLabs step is skipped. */
  elevenLabsApiKey?: string;
  /** The ElevenLabs voice id; absent, the owner's own voice speaks. */
  elevenLabsVoiceId?: string;
  /** The owner's TTS service key (k-tts-1); absent, the omnivoice step is skipped. */
  omnivoiceApiKey?: string;
  /** Its endpoint, `OMNIVOICE_URL` (k-omnivoice-url-1); absent or invalid, the omnivoice step is skipped. */
  omnivoiceUrl?: string;
  /** One stage line per skipped or failed step (k-tts-2); absent, no line is written. */
  onStage?: (stage: string, fields?: Record<string, unknown>) => void;
  /** Tests pass a fake; the server uses fetch. */
  fetchImpl?: typeof fetch;
};

/** The fixed speech chain (k-tts-2): the config picks the first step, the steps after it follow. */
const SPEECH_CHAIN = ["breeze-local", "omnivoice", "elevenlabs", "fish"] as const;

/** One step of the chain: a provider the config may name as the first choice. */
export type TtsStep = (typeof SPEECH_CHAIN)[number];

/**
 * The inline tags the owner's omnivoice voices as sounds, in the model's order. Source: the
 * k2-fsa/OmniVoice README, "Non-Verbal & Pronunciation Control".
 */
export const OMNIVOICE_TAGS = [
  "[laughter]",
  "[sigh]",
  "[confirmation-en]",
  "[question-en]",
  "[question-ah]",
  "[question-oh]",
  "[question-ei]",
  "[question-yi]",
  "[surprise-ah]",
  "[surprise-oh]",
  "[surprise-wa]",
  "[surprise-yo]",
  "[dissatisfaction-hnn]",
] as const;

/**
 * What one engine voices beyond words (k-speechv4-1): the one source of the speech line and of the
 * removal, so they cannot disagree. `voices` is the tags the host keeps for it (a fixed list, `[]`
 * for none, or `"every"` cue in square brackets); `says` is the engine's own sentence on how it
 * reads a cue, used only with `"every"` (a list or none gets the host's generated sentence, as
 * today). `model`, absent, matches every model.
 */
export type SpeechEngine =
  | { step: TtsStep; model?: (configured: string) => boolean; voices: "every"; says: string }
  | { step: TtsStep; model?: (configured: string) => boolean; voices: readonly string[] };

/**
 * An Eleven v4 id other than Turbo: `eleven_v4` itself or `eleven_v4_<suffix>`; must not match a
 * later major like `eleven_v40`. `eleven_v4_turbo` matches but has its own entry earlier in
 * `SPEECH_ENGINES`.
 */
const V4_MODEL = /^eleven_v4(?:$|_)/;

/**
 * Today's every-cue sentence (k-voicetag-1), kept unchanged; Fish and Eleven v3 voice any cue in
 * square brackets. Vendor source for a cue in square brackets on Eleven v3 and v4:
 * https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/how-do-audio-tags-work-with-eleven-v3-and-v4
 * "written in English" is not vendor-backed: it is on no vendor page (k-speechv4-1 evidence) and
 * is k-voicetag-1's own wording. No Fish page is cited for this sentence.
 */
const TAG_CUE =
  "It voices a cue in square brackets, written in English inside a sentence, as a tone or a sound, for example [happy], [whispering] or [laughing]; it has no fixed list of cues.";

/**
 * Eleven v4 Turbo's own facts: a short instruction in brackets where the delivery changes, several
 * of them in one pair separated by commas. Sources:
 * https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/how-do-audio-tags-work-with-eleven-v3-and-v4
 * ("Wrap a short instruction in square brackets and place it in the text where the delivery should
 * change"; "Eleven v4 Turbo (`eleven_v4_turbo`) also supports audio tags") and
 * https://elevenlabs.io/blog/elevenlabs-audio-tags-list ("Separate Audio Tags with a comma inside
 * one set of brackets, like [whispering, playful]").
 */
const V4_TURBO_CUE =
  "It voices a short instruction in square brackets at the point in a sentence where the delivery changes; one pair of brackets may hold several instructions separated by commas, for example [whispering, playful]; it has no fixed list of them.";

/**
 * Eleven v4's own facts: the Turbo sentence plus the two the best-practices page states for Eleven
 * v4. Under "Punctuation significantly affects delivery in v4:" it lists
 * "Ellipses (...) add pauses and weight"; and "Eleven v4 understands IPA symbols when they are
 * wrapped in forward slashes in your text":
 * https://elevenlabs.io/docs/overview/capabilities/text-to-speech/best-practices
 */
const V4_CUE = `${V4_TURBO_CUE} An ellipsis adds a pause, and IPA written between forward slashes is spoken as that pronunciation.`;

const BREEZE_CUE =
  "It voices inline vocal events directly in the sentence: Chinese [笑], [叹气], [咳嗽], [清嗓子] and English (laugh), (sigh), (cough), (clears throat). When a sentence needs specific emotion or delivery, put one short [语气 ...] cue before it (for example [语气 温柔亲昵，语速偏慢] or [语气 认真沉稳]); describe only emotion, pace, and tone, never speaker age or gender, and omit it for ordinary neutral replies.";

/** Every engine the host can speak with, in match order: the first entry whose step and model fit (k-speechv4-1). */
export const SPEECH_ENGINES: readonly SpeechEngine[] = [
  // Local Breeze TTS 2: native vocal events + inline [语气 ...] direction cues extracted into `instruct`.
  { step: "breeze-local", voices: "every", says: BREEZE_CUE },
  // The owner's omnivoice: its own fixed tag list, in the model's order.
  { step: "omnivoice", voices: OMNIVOICE_TAGS },
  // Eleven v4 Turbo: v4's instruction cues; no vendor page states the ellipsis and IPA facts for it by name.
  { step: "elevenlabs", model: (configured) => resolveElevenLabsModel(configured).startsWith("eleven_v4_turbo"), voices: "every", says: V4_TURBO_CUE },
  // Eleven v4 other than Turbo (caught above): v4's own facts, the ellipsis pause and IPA included.
  { step: "elevenlabs", model: (configured) => V4_MODEL.test(resolveElevenLabsModel(configured)), voices: "every", says: V4_CUE },
  // Eleven v3 and newer besides v4: the shared audio-tag sentence (k-voicetag-1).
  { step: "elevenlabs", model: (configured) => elevenLabsSupportsAudioTags(resolveElevenLabsModel(configured)), voices: "every", says: TAG_CUE },
  // Older ElevenLabs models, and another provider's id left in the config: no tag at all.
  { step: "elevenlabs", voices: [] },
  // Fish voices every cue; the chain's last step.
  { step: "fish", voices: "every", says: TAG_CUE },
];

/**
 * The engine one step runs with (k-speechv4-1): the first declaration whose `step` is `step` and
 * whose `model`, if any, accepts `ttsModel ?? config.providers.tts.model`. Every step ends with an
 * entry without `model`, and every caller passes a `TtsStep` (`voicedText`, and `speechCardLine`
 * through `stepsFrom`), so one always matches (d-speechtidy-2).
 */
const engineOf = (step: TtsStep, ttsModel?: string): SpeechEngine => {
  const configured = ttsModel ?? config.providers.tts.model;
  return SPEECH_ENGINES.find((entry) => entry.step === step && (entry.model === undefined || entry.model(configured)))!;
};

/** A tag: square brackets around 1 to 60 letters, spaces, commas, colons or hyphens starting with a letter; must not match numeric brackets like `[1]` or `a[0]`. */
const TAG = /\[\p{L}[\p{L},，:： -]{0,59}\]/gu;

/** Whether `text` holds at least one letter or digit outside inline `[tag]` markers. */
export const hasSpokenWords = (text: string): boolean => /[\p{L}\p{N}]/u.test(text.replace(TAG, ""));

/**
 * The text one step is given (k-voicetag-1). Pure tag-only text without spoken words returns "".
 * A step that voices every tag gets text with spoken words unchanged. Otherwise each unsupported tag
 * is removed, runs of whitespace become one space, ends are trimmed, and a result with no letter or digit is "".
 * Deterministic, no model: delivery, the same kind of rule as `speakable()`.
 */
export function voicedText(step: TtsStep, text: string, ttsModel?: string): string {
  if (!hasSpokenWords(text)) return "";
  const voiced = engineOf(step, ttsModel).voices;
  if (voiced === "every") return text;
  const kept = text
    .replace(TAG, (tag) => (voiced.includes(tag) ? tag : ""))
    .replace(/\s+/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(kept) ? kept : "";
}

/**
 * The speech service's fact line (k-voicetag-1): the controller turn gives it only to a turn whose
 * reply is spoken, and the old path's persona card still ends with it (k-speechfacts-1). Built from
 * the same engine declarations `voicedText` removes by, so the line and the removal cannot disagree.
 */
export function speechCardLine(provider: string, ttsModel?: string): string {
  const [first = "fish", ...rest] = stepsFrom(provider);
  const engine = engineOf(first, ttsModel);
  const head = `Speech: ${first} voices your spoken words.`;
  const own =
    engine.voices === "every"
      ? `${head} ${engine.says}`
      : engine.voices.length === 0
        ? `${head} It voices no tag: the host removes a tag in square brackets before the sentence is voiced.`
        : `${head} It voices these tags, written inline in a sentence, as sounds: ${engine.voices.join(", ")}. The host removes any other tag in square brackets before the sentence is voiced.`;
  return rest.length === 0
    ? own
    : `${own} When ${first} cannot start a sentence, ${rest.join(", then ")} voices it, and the host removes the tags that engine does not voice.`;
}

/**
 * The steps one sentence may be tried on, in order: from the config's provider down the chain. A
 * provider the chain does not name speaks Fish alone, the way every provider that was not
 * omnivoice or ElevenLabs already did.
 */
const stepsFrom = (provider: string): TtsStep[] => {
  const start = SPEECH_CHAIN.findIndex((step) => step === provider);
  return start === -1 ? ["fish"] : SPEECH_CHAIN.slice(start);
};

/** What a step throws before any request when its env is incomplete: fixed text naming the key, never a value. */
const CONFIG_REASONS = [
  "OMNIVOICE_API_KEY is not set",
  "OMNIVOICE_URL is not set",
  "OMNIVOICE_URL is invalid",
  "ELEVENLABS_API_KEY is not set",
];

/**
 * The reason one stage line carries (k-tts-2): fixed text only (k-omnivoice-url-1, E2, D6). An
 * answer body can echo the key or the endpoint, so an HTTP failure (`<provider> tts failed: <status>
 * <body>`, which must not match a stream error without a status) gives its status alone; a missing
 * or invalid setting gives its fixed line, and anything else its category.
 */
const fallbackReason = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  if (CONFIG_REASONS.includes(message)) return message;
  const failed = /^(?:fish|elevenlabs|breeze-local) tts failed: (\d+)/.exec(message);
  if (failed !== null) return `HTTP ${failed[1]}`;
  return error instanceof Error && error.name === "AbortError" ? "aborted" : "network error";
};

/** One step's stream: today's call of its synthesizer, or the error its missing key throws. */
const stepStream = (
  step: TtsStep,
  text: string,
  signal: AbortSignal,
  options: TtsOptions,
  firstChoice: boolean,
  configuredModel: string,
): AsyncGenerator<Uint8Array> => {
  const shared = options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl };
  if (step === "breeze-local") return synthesizeBreezeLocal(text, signal, shared);
  if (step === "omnivoice") {
    const apiKey = options.omnivoiceApiKey;
    if (apiKey === undefined || apiKey === "") throw new Error("OMNIVOICE_API_KEY is not set");
    if (options.omnivoiceUrl === undefined || options.omnivoiceUrl.trim() === "") throw new Error("OMNIVOICE_URL is not set");
    // Never `url: undefined`: `voice/tts.ts` would then send the omnivoice key to Fish.
    const url = parseOmnivoiceUrl(options.omnivoiceUrl);
    if (url === undefined) throw new Error("OMNIVOICE_URL is invalid");
    return synthesizeFish(text, signal, { apiKey, url, ...shared });
  }
  if (step === "elevenlabs") {
    const apiKey = options.elevenLabsApiKey;
    if (apiKey === undefined || apiKey === "") throw new Error("ELEVENLABS_API_KEY is not set");
    return synthesizeElevenLabs(text, signal, {
      apiKey,
      model: resolveElevenLabsModel(configuredModel),
      ...(options.elevenLabsVoiceId === undefined ? {} : { voiceId: options.elevenLabsVoiceId }),
      ...shared,
    });
  }
  // Never `model: omnivoice` or an ElevenLabs id: Fish would not know it. As the first choice Fish
  // speaks with the config's model; as a step under another provider it speaks with the first
  // pair's free model, the same guard ElevenLabs has for its own (k-tts-1).
  return synthesizeFish(text, signal, {
    apiKey: options.fishApiKey,
    model: firstChoice ? configuredModel : VOICE_PAIRS[0].tts.model,
    ...(options.fishVoiceId === undefined ? {} : { voiceId: options.fishVoiceId }),
    ...shared,
  });
};

/** A step's own signal (d-voiceflush-1): it aborts with the caller's, or when `ms` passes before `clear`. */
const firstChunkDeadline = (signal: AbortSignal, ms: number) => {
  const timer = new AbortController();
  const handle = setTimeout(() => timer.abort(), ms);
  return {
    signal: AbortSignal.any([signal, timer.signal]),
    passed: () => timer.signal.aborted,
    clear: () => clearTimeout(handle),
  };
};

/** The synthesizer of the first provider the config names, with the fixed chain under it. */
export function createTts(options: TtsOptions): TtsSynthesizer {
  return async function* speak(text: string, signal: AbortSignal, firstChunkMs?: number): AsyncGenerator<Uint8Array> {
    // The chain is decided per sentence: a service that was asleep for this one is tried first
    // again for the next, so nothing remembers that a step failed (k-tts-2).
    const activeTts = config.providers.tts;
    const steps = stepsFrom(activeTts.provider);
    for (const [index, step] of steps.entries()) {
      const next = steps[index + 1];
      // A sentence that was only tags this step does not voice has nothing to say: no request, no
      // chunk, no fallback line (k-voicetag-1).
      const stepText = voicedText(step, text, activeTts.model);
      if (stepText === "") return;
      // Once a step yielded a chunk the sentence is that step's: a later failure is thrown, not
      // passed on, an abort is never a fallback, and the last step's failure is its own.
      let spoken = false;
      // A step with a next step runs on its own signal when the caller gives a deadline; its passing counts as a failure.
      const deadline = firstChunkMs !== undefined && next !== undefined ? firstChunkDeadline(signal, firstChunkMs) : undefined;
      try {
        for await (const chunk of stepStream(step, stepText, deadline?.signal ?? signal, options, index === 0, activeTts.model)) {
          deadline?.clear();
          spoken = true;
          yield chunk;
        }
        return;
      } catch (error) {
        if (spoken || signal.aborted || next === undefined) throw error;
        const reason = deadline?.passed() === true ? `no audio in ${firstChunkMs} ms` : fallbackReason(error);
        options.onStage?.("tts_fallback", { from: step, to: next, reason });
      } finally {
        deadline?.clear();
      }
    }
  };
}

/** Splits an incremental text stream into complete sentences and yields TTS chunks through `speak`. */
async function* speakSentencesFromStream(
  texts: AsyncIterable<string>,
  signal: AbortSignal,
  speak: TtsSynthesizer,
  firstChunkMs?: number,
): AsyncGenerator<Uint8Array> {
  let pending = "";
  for await (const delta of texts) {
    if (signal.aborted) return;
    pending += delta;
    const { complete, rest } = splitSentences(pending);
    pending = rest;
    for (const sentence of complete) {
      const trimmed = sentence.trim();
      if (trimmed !== "") yield* speak(trimmed, signal, firstChunkMs);
    }
  }
  const tail = pending.trim();
  if (tail !== "" && !signal.aborted) yield* speak(tail, signal, firstChunkMs);
}

/**
 * Bidirectional streaming-input TTS (k-voicestream-1): when ElevenLabs is the active provider and
 * keyed, pushes incremental text directly over a WebSocket (`/v1/text-to-dialogue/stream-input` for
 * v3/v4+, `/v1/text-to-speech/{voiceId}/stream-input` for v2/v2.5), falling back to Fish before the
 * first audio chunk; other providers reuse `createTts` sentence by sentence.
 */
export function createTtsStream(options: TtsOptions & { openSocket?: OpenHeaderSocket }): TtsStreamSynthesizer {
  const speak = createTts(options);
  const speakFishFallback: TtsSynthesizer = async function* (text, signal) {
    yield* synthesizeFish(text, signal, {
      apiKey: options.fishApiKey,
      model: VOICE_PAIRS[0].tts.model,
      ...(options.fishVoiceId === undefined ? {} : { voiceId: options.fishVoiceId }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    });
  };

  return async function* stream(texts: AsyncIterable<string>, signal: AbortSignal, firstChunkMs?: number): AsyncGenerator<Uint8Array> {
    const activeTts = config.providers.tts;
    const elevenKey = options.elevenLabsApiKey;
    if (activeTts.provider !== "elevenlabs" || elevenKey === undefined || elevenKey === "") {
      yield* speakSentencesFromStream(texts, signal, speak, firstChunkMs);
      return;
    }

    const iterator = texts[Symbol.asyncIterator]();
    const seen: string[] = [];
    let handoff = false;
    let sawRawText = false;
    let sentSpokenText = false;
    let inputDone = false;
    let pendingNext: Promise<IteratorResult<string>> | undefined;

    const timeoutController = new AbortController();
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const startDeadline = () => {
      if (firstChunkMs === undefined || deadlineTimer !== undefined || signal.aborted) return;
      deadlineTimer = setTimeout(() => timeoutController.abort(), firstChunkMs);
    };
    const clearDeadline = () => {
      if (deadlineTimer === undefined) return;
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    };
    const elevenSignal = firstChunkMs !== undefined ? AbortSignal.any([signal, timeoutController.signal]) : signal;

    const elevenTexts = (async function* (): AsyncGenerator<string> {
      while (!handoff && !inputDone && !signal.aborted) {
        pendingNext ??= iterator.next();
        const next = await pendingNext;
        if (handoff) break;
        pendingNext = undefined;
        if (next.done) {
          inputDone = true;
          break;
        }
        const raw = next.value;
        if (raw === "") continue;
        sawRawText = true;
        seen.push(raw);
        const filtered = voicedText("elevenlabs", raw, activeTts.model);
        if (filtered === "") continue;
        sentSpokenText = true;
        startDeadline();
        yield filtered;
      }
    })();

    let spoken = false;
    try {
      for await (const chunk of synthesizeStream(elevenTexts, elevenSignal, {
        apiKey: elevenKey,
        model: activeTts.model,
        ...(options.elevenLabsVoiceId === undefined ? {} : { voiceId: options.elevenLabsVoiceId }),
        ...(options.openSocket === undefined ? {} : { openSocket: options.openSocket }),
        onFirstAudio: (t) =>
          options.onStage?.("tts_first_audio", {
            model: activeTts.model,
            open_ms: t.openMs,
            wait_ms: t.waitMs,
            first_audio_ms: t.firstAudioMs,
          }),
      })) {
        clearDeadline();
        spoken = true;
        yield chunk;
      }
      return;
    } catch (error) {
      handoff = true;
      // Only a stream that actually sent text (or never finished pulling due to failure) falls back;
      // a stream whose entire input was unsupported tags intentionally produces nothing (k-voicetag-1).
      if (spoken || signal.aborted || (sawRawText && !sentSpokenText)) throw error;
      const reason = timeoutController.signal.aborted ? `no audio in ${firstChunkMs} ms` : fallbackReason(error);
      options.onStage?.("tts_fallback", { from: "elevenlabs", to: "fish", reason });
    } finally {
      clearDeadline();
    }

    const replayTexts = (async function* (): AsyncGenerator<string> {
      for (const item of seen) yield item;
      while (!inputDone && !signal.aborted) {
        const active = pendingNext ?? iterator.next();
        pendingNext = undefined;
        const next = await active;
        if (next.done) {
          inputDone = true;
          break;
        }
        if (next.value !== "") yield next.value;
      }
    })();
    yield* speakSentencesFromStream(replayTexts, signal, speakFishFallback, firstChunkMs);
  };
}
