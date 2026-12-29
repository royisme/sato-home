// Local Cohere ASR (`cohere-stt-serve` on this Mac): an OpenAI-style `/v1/audio/transcriptions`
// upload of one utterance as a 16 kHz WAV. `CohereLocalSttTurn` is a live turn without interims: it
// keeps the frames and sends them once at the end; a failure is an `stt_error` line and an empty
// result, so `FallbackSttTurn` hands the audio to Gemini. No key: the service listens on loopback.
//
// Callers: `voice/stt-fallback.ts` (the streaming pick `cohere-local`), `voice/stt-batch.ts` (a whole
// recording), `ops/provider-probes.ts` (its `/health`) and tests, which pass `url` and `fetchImpl`.

import type { SttCallbacks, SttTurnLike, Transcript } from "./stt";
import { joinFrames, wav } from "./stt-batch";

/** The service's default address; HOMEAGENT_COHERE_STT_URL or a `url` argument replaces it. */
export const LOCAL_COHERE_STT_URL = "http://127.0.0.1:18091/v1/audio/transcriptions";
/** How long one utterance may take; the speaker is waiting for the reply. */
const TURN_TIMEOUT_MS = 10_000;
/** 100 ms at 16 kHz: shorter audio holds no word and is dropped without a request. */
const MIN_SAMPLES = 1600;

export const cohereSttUrl = (): string => process.env.HOMEAGENT_COHERE_STT_URL || LOCAL_COHERE_STT_URL;

/** The transcript of 16 kHz mono samples, trimmed; "" when the answer has no text. A refused request throws. */
export async function transcribeCohereLocal(
  pcm: Int16Array,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  url: string = cohereSttUrl(),
): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(wav(pcm))], { type: "audio/wav" }), "audio.wav");
  form.append("response_format", "json");
  const response = await fetchImpl(url, { method: "POST", body: form, signal });
  const body = await response.text();
  if (!response.ok) throw new Error(`cohere-local stt failed: ${response.status} ${body.slice(0, 200)}`);
  try {
    // boundary: the service's JSON answer; any other shape is no words (D11)
    const payload = JSON.parse(body) as { text?: unknown };
    return typeof payload.text === "string" ? payload.text.trim() : "";
  } catch {
    return "";
  }
}

/** One utterance sent whole at its end; an error or an empty answer is the dropped result. */
export class CohereLocalSttTurn implements SttTurnLike {
  private frames: Int16Array[] = [];
  private readonly closed = new AbortController();

  constructor(private readonly options: { callbacks: SttCallbacks; url?: string; fetchImpl?: typeof fetch }) {}

  send(pcm: Int16Array): void {
    this.frames.push(pcm.slice());
  }

  async end(spokenMs: number): Promise<Transcript> {
    const pcm = joinFrames(this.frames);
    this.frames = [];
    const dropped = { empty: "dropped", spokenMs } as const;
    if (pcm.length < MIN_SAMPLES) return dropped;
    const startedAt = Date.now();
    const stage = (name: string, message?: string) =>
      this.options.callbacks.onStage?.(name, { provider: "cohere-local", ms: Date.now() - startedAt, ...(message === undefined ? {} : { message }) });
    try {
      const signal = AbortSignal.any([this.closed.signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]);
      const text = await transcribeCohereLocal(pcm, signal, this.options.fetchImpl, this.options.url);
      if (text !== "") return { text };
      stage("stt_empty");
      return dropped;
    } catch (error) {
      stage("stt_error", error instanceof Error ? error.message : String(error));
      return dropped;
    }
  }

  close(): void {
    this.frames = [];
    this.closed.abort();
  }
}
