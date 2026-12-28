// The cascade behind the voice provider seam (s-voice-seam): the host's own listen-and-speak stack
// as one VoiceProvider — one STT session per spoken turn (stt.ts) and sentence-at-a-time TTS over
// the TtsSynthesizer seam (s-voice-1). The host still owns the VAD: it calls activityStart and
// activityEnd, so `final` leaves this provider only after the host ended the turn, and the
// empty-final rule of docs/phase-1.md section 6 drops a silent turn without a model call.
// Caller: voice-loop.ts, one provider per connection; turn.ts knows nothing of STT or TTS.

import type { VoiceProvider, VoiceProviderEvents, VoiceProviderEventName } from "./provider";
import { speakable, splitSentences, unfinishedAt, withoutLinks } from "./speakable";
import type { SttCallbacks, SttTurnLike, Transcript } from "./stt";

/** Frames kept before a confirmed speech start, so the turn still hears the first syllable (25 x 20 ms). */
export const PRE_SPEECH_FRAMES = 25;

export type CascadeOptions = {
  /** One transcription session per spoken turn; the real one is `SttTurn`. */
  stt: (callbacks: SttCallbacks) => SttTurnLike;
  /** One TTS stream per sentence; the real one is `createTts` (the s-voice-1 seam). */
  tts: (text: string, signal: AbortSignal) => AsyncIterable<Uint8Array>;
  /** The loop's clock: the speech start of `final` reads it. */
  now(): number;
  /** One stage line by name, the channel stt.ts already uses. */
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export class CascadeProvider implements VoiceProvider {
  readonly endpointing = "host";
  readonly streamsText = true;

  /** The last PRE_SPEECH_FRAMES frames, resent into the session a speech start opens. */
  private readonly ring: Int16Array[] = [];
  private session?: SttTurnLike;
  private speechStartMs = 0;
  /** Grows by 1 per speak: a newer speak supersedes the old one's late sentences and audio. */
  private speakEpoch = 0;
  /** The epoch `stop` cut; its chunks never reach the host. */
  private stoppedAt = 0;
  private readonly handlers: Partial<{ [K in VoiceProviderEventName]: VoiceProviderEvents[K] }> = {};

  constructor(private readonly options: CascadeOptions) {}

  on<K extends VoiceProviderEventName>(event: K, handler: VoiceProviderEvents[K]): void {
    this.handlers[event] = handler;
  }

  audio(frame: Int16Array): void {
    this.ring.push(frame);
    if (this.ring.length > PRE_SPEECH_FRAMES) this.ring.shift();
    this.session?.send(frame);
  }

  activityStart(): void {
    this.speechStartMs = this.options.now();
    const session = this.options.stt({
      onInterim: (text) => this.emit("partial", text),
      onStage: this.options.onStage,
    });
    this.session = session;
    // The owner's first syllables are in the ring: a session that opens 200 ms later still hears them.
    for (const frame of this.ring.splice(0)) session.send(frame);
  }

  activityEnd(): void {
    // The host ends the turn from its VAD, always after the activityStart that opened the session.
    const session = this.session!;
    this.session = undefined;
    const spokenMs = this.options.now() - this.speechStartMs;
    void session.end(spokenMs).then((transcript) => {
      if ("text" in transcript) {
        this.emit("final", { text: transcript.text, speechStartMs: this.speechStartMs });
        return;
      }
      // Nothing came back: silence, echo or noise. The host drops the turn (f-quiet).
      this.emit("error", `empty final at ${transcript.spokenMs} ms (dropped)`);
    });
  }

  async speak(deltas: AsyncIterable<string>, signal: AbortSignal): Promise<"played" | "interrupted"> {
    const epoch = ++this.speakEpoch;
    let pending = "";
    let chain: Promise<void> = Promise.resolve();
    let failed = false;
    try {
      for await (const delta of deltas) {
        pending += delta;
        // A link or URL still arriving waits in the buffer, so a `?` or `.` inside it never splits a sentence.
        const held = unfinishedAt(pending);
        const { complete, rest } = splitSentences(withoutLinks(pending.slice(0, held)));
        pending = rest + pending.slice(held);
        for (const sentence of complete) {
          const text = sentence.trim();
          if (text === "") continue;
          // TTS of a later sentence starts while the deltas of the reply keep arriving.
          chain = chain.then(() => this.speakSentence(text, signal, epoch)).catch((error: unknown) => {
            // An abort is the barge-in, not a failure; anything else the host reports.
            if (error instanceof Error && error.name === "AbortError") return;
            failed = true;
            this.emit("error", messageOf(error));
          });
        }
      }
      const tail = pending.trim();
      if (tail !== "") {
        chain = chain.then(() => this.speakSentence(tail, signal, epoch)).catch((error: unknown) => {
          if (error instanceof Error && error.name === "AbortError") return;
          failed = true;
          this.emit("error", messageOf(error));
        });
      }
    } catch {
      // The reply's text stream failed mid-reply: the host's wrapper already reported it. The
      // sentences already queued still play out below, so a barge-in during them still works.
      failed = true;
    }
    await chain;
    return failed || signal.aborted || !this.alive(epoch) ? "interrupted" : "played";
  }

  stop(): void {
    this.stoppedAt = this.speakEpoch;
  }

  close(): void {
    this.session?.close();
    this.session = undefined;
    this.stop();
    this.emit("closed");
  }

  /** False once a newer speak superseded this one or `stop` cut it: its audio is not the host's. */
  private alive(epoch: number): boolean {
    return epoch === this.speakEpoch && epoch > this.stoppedAt;
  }

  /** One sentence: recorded by the host (`spokenText`), then synthesized chunk by chunk (`audio`). */
  private async speakSentence(raw: string, signal: AbortSignal, epoch: number): Promise<void> {
    // A barge-in or a failed sentence stops the chain here: no later sentence of this reply is
    // recorded or sent to TTS.
    if (signal.aborted) return;
    // What the engine reads and the host records is the cleaned sentence.
    const text = speakable(raw);
    if (text === "") return;
    await this.emit("spokenText", text);
    for await (const pcm of this.options.tts(text, signal)) {
      // The reply was cleared (stop/abort) while this chunk was in flight: it does not reach the page.
      if (signal.aborted || !this.alive(epoch)) return;
      this.emit("audio", pcm);
    }
  }

  /** Report one event to its handler, if the host set one; `spokenText`'s promise is awaited above. */
  private emit<K extends VoiceProviderEventName>(event: K, ...args: Parameters<VoiceProviderEvents[K]>): unknown {
    const handler = this.handlers[event] as ((...args: unknown[]) => unknown) | undefined;
    return handler?.(...args);
  }
}

export { splitSentences };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
