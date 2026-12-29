// Fallback STT (k-sttfb-1, k-voicestream-1): wraps the primary live turn so an utterance it failed
// on (`stt_error` or `stt_timeout`) is sent to the other provider's batch recognizer once, while a
// clean empty answer is never retried. Read the primary pick per turn (d-sttpick-2); without the
// ElevenLabs key, Gemini Live stands alone.
// Caller: `voice/speech.ts`. Tests replace `build`, `fetchImpl`, either socket factory, or `fallback`.

import { STT_MODELS, type VoicePair } from "../config/model-lists";
import { redact, SttTurn, type OpenSocket, type SttCallbacks, type SttTurnLike, type Transcript } from "./stt";
import { joinFrames, transcribeGemini } from "./stt-batch";
import { ElevenLabsLiveSttTurn, transcribeElevenLabs, type OpenHeaderSocket } from "./stt-elevenlabs-live";
import { CohereLocalSttTurn } from "./stt-local-cohere";

export { transcribeElevenLabs };

/** How long the fallback may take; the turn has already waited for the primary. */
const FALLBACK_TIMEOUT_MS = 10_000;
/** The provider refuses a file under 100 ms; 1600 samples at 16 kHz is that 100 ms. */
const MIN_FALLBACK_SAMPLES = 1600;

export type FallbackSttOptions = {
  /** The caller's callbacks; `onStage` is observed for the failure and passed on to the primary. */
  callbacks: SttCallbacks;
  /** Builds the primary turn with the observed callbacks. */
  build(callbacks: SttCallbacks): SttTurnLike;
  /** API key used by the default ElevenLabs batch fallback (or secret to redact). */
  apiKey?: string;
  /** Optional custom batch fallback; defaults to ElevenLabs batch (`transcribeElevenLabs`). */
  fallback?: (pcm: Int16Array, signal: AbortSignal) => Promise<string>;
  /** Tests pass a fake; the server uses fetch. */
  fetchImpl?: typeof fetch;
};

/** One turn behind a second provider: the audio the primary could not transcribe is sent to batch once. */
export class FallbackSttTurn implements SttTurnLike {
  private readonly primary: SttTurnLike;
  /** Every frame this turn sent, in spoken order: what the fallback transcribes. */
  private readonly frames: Int16Array[] = [];
  /** Whether the primary reported a provider failure; a clean empty answer never sets it. */
  private failed = false;

  constructor(private readonly options: FallbackSttOptions) {
    this.primary = options.build({
      onInterim: options.callbacks.onInterim,
      onStage: (stage, fields) => {
        if (stage === "stt_error" || stage === "stt_timeout") this.failed = true;
        options.callbacks.onStage?.(stage, fields);
      },
    });
  }

  send(pcm: Int16Array): void {
    this.frames.push(pcm.slice());
    this.primary.send(pcm);
  }

  async end(spokenMs: number): Promise<Transcript> {
    const result = await this.primary.end(spokenMs);
    if ("text" in result) return result;
    const apiKey = this.options.apiKey ?? "";
    const useFallback = this.options.fallback !== undefined || apiKey !== "";
    // Silence, echo or noise: the primary reported nothing, and a second provider would hear nothing.
    const kept = this.frames.reduce((count, frame) => count + frame.length, 0);
    if (!this.failed || !useFallback || kept < MIN_FALLBACK_SAMPLES) return result;
    return this.transcribe(apiKey, result);
  }

  close(): void {
    this.frames.length = 0;
    this.primary.close();
  }

  /** One batch request for the kept audio; any failure returns the primary's empty result. */
  private async transcribe(apiKey: string, empty: Extract<Transcript, { empty: "dropped" }>): Promise<Transcript> {
    const pcm = joinFrames(this.frames);
    const startedAt = Date.now();
    // `ok` is the transcript that came back, so the stage line and the result never disagree.
    const stage = (ok: boolean, message?: string): void =>
      this.options.callbacks.onStage?.("stt_fallback", {
        ok,
        ms: Date.now() - startedAt,
        audio_ms: Math.round(pcm.length / 16), // 16 samples per millisecond at 16 kHz
        ...(message === undefined ? {} : { message }),
      });
    try {
      const signal = AbortSignal.timeout(FALLBACK_TIMEOUT_MS);
      const runFallback = this.options.fallback ?? ((audio: Int16Array, abort: AbortSignal) =>
        transcribeElevenLabs(audio, apiKey, abort, this.options.fetchImpl));
      const text = await runFallback(pcm, signal);
      if (text === "") {
        stage(false, "empty transcript");
        return empty;
      }
      stage(true);
      return { text };
    } catch (error) {
      stage(false, redact(error instanceof Error ? error.message : String(error), apiKey));
      return empty;
    }
  }
}

/** Open the picked provider for this turn, with the other provider in reserve when keyed. */
export function sttFactory(
  geminiKey: string,
  elevenLabsKey: string | undefined,
  readStt: () => VoicePair["stt"],
  deps?: { openSocket?: OpenHeaderSocket; openGeminiSocket?: OpenSocket; fetchImpl?: typeof fetch },
): (callbacks: SttCallbacks) => SttTurnLike {
  return (callbacks) => {
    const picked = readStt();
    const buildGemini = (observed: SttCallbacks) => new SttTurn({
      apiKey: geminiKey,
      callbacks: observed,
      model: picked.provider === "google" ? picked.model : STT_MODELS[1].model,
      ...(deps?.openGeminiSocket === undefined ? {} : { openSocket: deps.openGeminiSocket }),
    });
    // The local Cohere service first; an utterance it fails on goes to Gemini's batch once.
    if (picked.provider === "cohere-local") {
      return new FallbackSttTurn({
        callbacks,
        build: (observed) => new CohereLocalSttTurn({ callbacks: observed, ...(deps?.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }) }),
        apiKey: geminiKey,
        fallback: (pcm, signal) => transcribeGemini(pcm, geminiKey, signal, deps?.fetchImpl),
      });
    }
    if (elevenLabsKey === undefined || elevenLabsKey === "") return buildGemini(callbacks);
    if (picked.provider === "google") {
      return new FallbackSttTurn({ callbacks, build: buildGemini, apiKey: elevenLabsKey, fetchImpl: deps?.fetchImpl });
    }
    return new FallbackSttTurn({
      callbacks,
      build: (observed) =>
        new ElevenLabsLiveSttTurn({
          apiKey: elevenLabsKey,
          callbacks: observed,
          ...(deps?.openSocket === undefined ? {} : { openSocket: deps.openSocket }),
        }),
      apiKey: geminiKey,
      fallback: (pcm, signal) => transcribeGemini(pcm, geminiKey, signal, deps?.fetchImpl),
    });
  };
}
