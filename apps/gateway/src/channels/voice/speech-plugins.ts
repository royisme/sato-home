// LiveKit STT and TTS plugins backed by the gateway's shared Speech service (k-lkdevice-1, k-voicestream-1).
// HomeSTT streams 16 kHz mono PCM16 frames over Silero VAD into `speech.stt` (and falls back to `speech.transcribe`);
// HomeTTS streams incrementally cleaned text deltas into `speech.ttsStream` (or sentence-by-sentence `speech.tts`).

import {
  asLanguageCode,
  DEFAULT_API_CONNECT_OPTIONS,
  isStreamClosedError,
  mergeFrames,
  stt,
  tts,
  VADEventType,
  type APIConnectOptions,
  type AudioBuffer,
  type VAD,
} from "@livekit/agents";
import { AudioFrame, AudioResampler } from "@livekit/rtc-node";
import { randomUUID } from "node:crypto";
import type { Stage } from "../../ops/log";
import { speakable, splitSentences, unfinishedAt, withoutLinks } from "../../voice/speakable";
import type { Speech } from "../../voice/speech";
import type { SttTurnLike, Transcript } from "../../voice/stt";
import { hasSpokenWords } from "../../voice/tts-provider";

const SAMPLE_RATE = 16000;
const CHANNELS = 1;
// A first engine that sends no audio in this long is passed over (d-voiceflush-1); below SPEECH_IDLE_MS in session.ts.
const FIRST_CHUNK_MS = 4000;
const STREAM_TEXT_FLUSH_CHARS = 80;

export type HomeSpeechDeps = {
  speech: Pick<Speech, "transcribe" | "tts"> & Partial<Pick<Speech, "stt" | "ttsStream">>;
  vad?: VAD;
  onStage?: Stage;
};

export type HomeSTTDeps = {
  speech: Pick<Speech, "transcribe"> & Partial<Pick<Speech, "stt">>;
  vad?: VAD;
  onStage?: Stage;
  /** Called with the final transcript and 16 kHz mono PCM16 right before LiveKit receives it (k-geminidecision-1). */
  onUtteranceAudio?: (text: string, pcm: Int16Array) => void;
};

type TtsPluginDeps = {
  speech: Pick<Speech, "tts"> & Partial<Pick<Speech, "ttsStream">>;
};

function emptyTranscript(): stt.SpeechEvent {
  return {
    type: stt.SpeechEventType.FINAL_TRANSCRIPT,
    alternatives: [
      {
        language: asLanguageCode("und"),
        text: "",
        startTime: 0,
        endTime: 0,
        confidence: 1,
      },
    ],
  };
}

function toMono16k(buffer: AudioBuffer): AudioFrame {
  const frame = mergeFrames(buffer);
  if (frame.sampleRate === SAMPLE_RATE && frame.channels === CHANNELS) return frame;
  const resampler = new AudioResampler(frame.sampleRate, SAMPLE_RATE, CHANNELS);
  try {
    const frames = [...resampler.push(frame), ...resampler.flush()];
    if (frames.length === 0) return new AudioFrame(new Int16Array(0), SAMPLE_RATE, CHANNELS, 0);
    return mergeFrames(frames);
  } finally {
    resampler.close();
  }
}

function transcriptEvent(type: stt.SpeechEventType, text: string, speechEndTime?: number): stt.SpeechEvent {
  return {
    type,
    ...(speechEndTime === undefined ? {} : { speechEndTime }),
    alternatives: [
      {
        language: asLanguageCode("und"),
        text,
        startTime: 0,
        endTime: 0,
        confidence: 1,
      },
    ],
  };
}

function pushAlignedPcmChunks(
  queue: { put(item: tts.SynthesizedAudio | typeof tts.SynthesizeStream.END_OF_STREAM): void },
  requestId: string,
  chunk: Uint8Array,
  carry: number | undefined,
): number | undefined {
  if (chunk.length === 0) return carry;
  let bytes: Uint8Array;
  if (carry !== undefined) {
    bytes = new Uint8Array(1 + chunk.length);
    bytes[0] = carry;
    bytes.set(chunk, 1);
    carry = undefined;
  } else {
    bytes = chunk;
  }
  if (bytes.length % 2 === 1) {
    carry = bytes[bytes.length - 1];
    bytes = bytes.subarray(0, bytes.length - 1);
  }
  if (bytes.length === 0) return carry;
  const aligned = new Uint8Array(bytes);
  const pcm = new Int16Array(aligned.buffer);
  const frame = new AudioFrame(pcm, SAMPLE_RATE, CHANNELS, pcm.length);
  queue.put({ requestId, segmentId: requestId, frame, final: false });
  return carry;
}

/** STT plugin: streams via VAD + `speech.stt` when available, otherwise exposes batch `_recognize`. */
export class HomeSTT extends stt.STT {
  label = "homeagent-stt";
  readonly #deps: HomeSTTDeps;

  constructor(deps: HomeSTTDeps) {
    const canStream = deps.vad !== undefined && deps.speech.stt !== undefined;
    super({ streaming: canStream, interimResults: canStream });
    this.#deps = deps;
  }

  protected async _recognize(buffer: AudioBuffer, abortSignal?: AbortSignal): Promise<stt.SpeechEvent> {
    if (Array.isArray(buffer) && buffer.length === 0) return emptyTranscript();
    const frame = toMono16k(buffer);
    if (frame.samplesPerChannel === 0 || abortSignal?.aborted) return emptyTranscript();

    const result = await this.#deps.speech.transcribe(frame.data);
    const text = "text" in result ? result.text : "";
    if (!abortSignal?.aborted && text.trim() !== "") {
      this.#deps.onUtteranceAudio?.(text, frame.data);
    }
    return transcriptEvent(stt.SpeechEventType.FINAL_TRANSCRIPT, text);
  }

  stream(options?: { connOptions?: APIConnectOptions }): stt.SpeechStream {
    if (this.#deps.vad === undefined || this.#deps.speech.stt === undefined) {
      throw new Error("HomeSTT does not support streaming; wrap in stt.StreamAdapter");
    }
    return new HomeSTTStream(this, this.#deps.vad, this.#deps, options?.connOptions);
  }
}

class HomeSTTStream extends stt.SpeechStream {
  label = "homeagent-stt-stream";
  readonly #vadStream: ReturnType<VAD["stream"]>;
  readonly #deps: HomeSTTDeps;
  #activeTurn?: SttTurnLike;

  constructor(owner: HomeSTT, vad: VAD, deps: HomeSTTDeps, connOptions?: APIConnectOptions) {
    super(owner, undefined, connOptions);
    this.#vadStream = vad.stream();
    this.#deps = deps;
  }

  override close(): void {
    this.#activeTurn?.close();
    this.#activeTurn = undefined;
    super.close();
    try {
      this.#vadStream.close();
    } catch {
      // @livekit/agents VADStream.close() can throw if output is already closed.
    }
  }

  protected async run(): Promise<void> {
    const forwardInput = async () => {
      for await (const item of this.input) {
        if (item === stt.SpeechStream.FLUSH_SENTINEL) {
          this.#vadStream.flush();
        } else {
          this.#vadStream.pushFrame(item);
        }
      }
      try {
        this.#vadStream.endInput();
      } catch (error) {
        if (isStreamClosedError(error)) return;
        // @livekit/agents@1.9.5 VADStream.endInput() closes input.writable while inputWriter locks it (vad.js:179).
        if (error instanceof TypeError) {
          try {
            this.#vadStream.close();
          } catch {
            // Ignore secondary close failure.
          }
          return;
        }
        throw error;
      }
    };

    const recognize = async () => {
      const startStt = this.#deps.speech.stt!;
      let spokenSamples = 0;
      for await (const ev of this.#vadStream) {
        if (this.abortSignal.aborted) break;
        if (ev.type === VADEventType.START_OF_SPEECH) {
          this.queue.put({ type: stt.SpeechEventType.START_OF_SPEECH });
          spokenSamples = 0;
          const turn = startStt({
            onInterim: (interim) => {
              const trimmed = interim.trim();
              if (trimmed !== "" && !this.abortSignal.aborted) {
                this.queue.put(transcriptEvent(stt.SpeechEventType.INTERIM_TRANSCRIPT, trimmed));
              }
            },
            ...(this.#deps.onStage === undefined ? {} : { onStage: this.#deps.onStage }),
          });
          this.#activeTurn = turn;
          if (ev.frames.length > 0) {
            const mono = toMono16k(ev.frames);
            if (mono.samplesPerChannel > 0) {
              spokenSamples += mono.samplesPerChannel;
              turn.send(mono.data);
            }
          }
          continue;
        }
        if (ev.type === VADEventType.INFERENCE_DONE) {
          if (ev.speaking && this.#activeTurn !== undefined && ev.frames.length > 0) {
            const mono = toMono16k(ev.frames);
            if (mono.samplesPerChannel > 0) {
              spokenSamples += mono.samplesPerChannel;
              this.#activeTurn.send(mono.data);
            }
          }
          continue;
        }
        if (ev.type === VADEventType.END_OF_SPEECH) {
          const speechEndTime = Date.now() - ev.silenceDuration - ev.inferenceDuration;
          this.queue.put({ type: stt.SpeechEventType.END_OF_SPEECH, speechEndTime });
          const turn = this.#activeTurn;
          this.#activeTurn = undefined;
          const fullFrame = ev.frames.length > 0 ? toMono16k(ev.frames) : undefined;
          const totalSamples = Math.max(spokenSamples, fullFrame?.samplesPerChannel ?? 0);
          spokenSamples = 0;
          const spokenMs = Math.round((totalSamples / SAMPLE_RATE) * 1000);
          let result: Transcript | undefined;
          if (turn !== undefined) {
            try {
              result = await turn.end(spokenMs);
            } catch {
              result = undefined;
            }
          }
          if (result === undefined && fullFrame !== undefined && fullFrame.samplesPerChannel > 0) {
            result = await this.#deps.speech.transcribe(fullFrame.data);
          }
          const finalText = result !== undefined && "text" in result ? result.text.trim() : "";
          if (finalText !== "") {
            if (!this.abortSignal.aborted && fullFrame !== undefined && fullFrame.samplesPerChannel > 0) {
              this.#deps.onUtteranceAudio?.(finalText, fullFrame.data);
            }
            this.queue.put(transcriptEvent(stt.SpeechEventType.FINAL_TRANSCRIPT, finalText, speechEndTime));
          }
        }
      }
      this.#activeTurn?.close();
      this.#activeTurn = undefined;
    };

    await Promise.all([forwardInput(), recognize()]);
  }
}

/** TTS plugin: streams incremental text via `speech.ttsStream` when present, else falls back to sentence chunks. */
export class HomeTTS extends tts.TTS {
  label = "homeagent-tts";
  readonly #deps: TtsPluginDeps;

  constructor(deps: TtsPluginDeps) {
    super(SAMPLE_RATE, CHANNELS, { streaming: deps.speech.ttsStream !== undefined });
    this.#deps = deps;
  }

  synthesize(
    text: string,
    connOptions: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS,
    abortSignal?: AbortSignal,
  ): tts.ChunkedStream {
    return new HomeTTSStream(this.#deps, text, this, connOptions, abortSignal);
  }

  stream(options?: { connOptions?: APIConnectOptions }): tts.SynthesizeStream {
    if (this.#deps.speech.ttsStream === undefined) {
      throw new Error("HomeTTS does not support streaming; wrap in tts.StreamAdapter");
    }
    return new HomeTTSSynthesizeStream(this.#deps, this, options?.connOptions);
  }
}

class HomeTTSStream extends tts.ChunkedStream {
  label = "homeagent-tts";
  readonly #deps: TtsPluginDeps;

  constructor(
    deps: TtsPluginDeps,
    text: string,
    owner: HomeTTS,
    connOptions: APIConnectOptions,
    abortSignal?: AbortSignal,
  ) {
    super(text, owner, connOptions, abortSignal);
    this.#deps = deps;
  }

  protected async run(): Promise<void> {
    const spoken = speakable(this.inputText);
    if (spoken === "") return;

    const requestId = randomUUID();
    let carry: number | undefined;

    for await (const chunk of this.#deps.speech.tts(spoken, this.abortSignal, FIRST_CHUNK_MS)) {
      if (this.abortSignal.aborted) break;
      carry = pushAlignedPcmChunks(this.queue, requestId, chunk, carry);
    }
  }
}

const hasUnclosedInline = (text: string): boolean => {
  const withoutFences = text.replace(/```[\s\S]*?```/g, "");
  if (withoutFences.includes("```")) return true;
  const openBracket = withoutFences.lastIndexOf("[");
  if (openBracket !== -1 && openBracket > withoutFences.lastIndexOf("]")) return true;
  const count = (pattern: RegExp) => (withoutFences.match(pattern) ?? []).length % 2 === 1;
  return count(/\*\*/g) || count(/__/g) || count(/~~/g) || count(/`/g);
};

class HomeTTSSynthesizeStream extends tts.SynthesizeStream {
  label = "homeagent-tts-stream";
  readonly #deps: TtsPluginDeps;

  constructor(deps: TtsPluginDeps, owner: HomeTTS, connOptions?: APIConnectOptions) {
    super(owner, connOptions);
    this.#deps = deps;
  }

  protected async run(): Promise<void> {
    const streamTts = this.#deps.speech.ttsStream!;
    const requestId = randomUUID();
    let carry: number | undefined;
    let started = false;
    const ensureStarted = () => {
      if (!started) {
        started = true;
        this.markStarted();
      }
    };

    const recordAndYield = (rawPiece: string): string | undefined => {
      const cleaned = speakable(rawPiece);
      if (cleaned === "" || !hasSpokenWords(cleaned)) return undefined;
      ensureStarted();
      return cleaned.endsWith(" ") ? cleaned : `${cleaned} `;
    };

    const inputQueue = this.input;
    const signal = this.abortSignal;
    const cleanedTexts = (async function* (): AsyncGenerator<string> {
      let pending = "";
      for await (const item of inputQueue) {
        if (signal.aborted) break;
        if (item === tts.SynthesizeStream.FLUSH_SENTINEL) {
          const piece = recordAndYield(pending);
          pending = "";
          if (piece !== undefined) yield piece;
          continue;
        }
        pending += item;
        const held = unfinishedAt(pending);
        if (held === 0) continue;
        const safe = pending.slice(0, held);
        if (hasUnclosedInline(safe)) continue;
        const { complete, rest } = splitSentences(withoutLinks(safe));
        if (complete.length > 0) {
          const toSpeak = complete.join("");
          if (hasSpokenWords(toSpeak)) {
            pending = rest + pending.slice(held);
            const piece = recordAndYield(toSpeak);
            if (piece !== undefined) yield piece;
            continue;
          }
        }
        const combinedRest = complete.length > 0 ? complete.join("") + rest : rest;
        if (combinedRest.length >= STREAM_TEXT_FLUSH_CHARS) {
          const splitAt = combinedRest.lastIndexOf(" ");
          if (splitAt > 0) {
            const head = combinedRest.slice(0, splitAt);
            if (hasSpokenWords(head)) {
              pending = combinedRest.slice(splitAt + 1) + pending.slice(held);
              const piece = recordAndYield(head);
              if (piece !== undefined) yield piece;
            }
          }
        }
      }
      if (!signal.aborted && pending !== "") {
        const piece = recordAndYield(pending);
        if (piece !== undefined) yield piece;
      }
    })();

    try {
      for await (const chunk of streamTts(cleanedTexts, this.abortSignal, FIRST_CHUNK_MS)) {
        if (this.abortSignal.aborted) break;
        carry = pushAlignedPcmChunks(this.queue, requestId, chunk, carry);
      }
    } catch (error) {
      if (this.abortSignal.aborted) return;
      throw error;
    }
    if (!this.abortSignal.aborted) this.queue.put(tts.SynthesizeStream.END_OF_STREAM);
  }
}
