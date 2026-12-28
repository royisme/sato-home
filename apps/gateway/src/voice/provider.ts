// The one voice channel seam (s-voice-seam): whatever listens and speaks sits behind it, and the
// host (Turn) knows only this interface. Voice is a channel — listen and speak — while the
// controller (Conversation) is the thinking; the cascade of stt.ts and the TtsSynthesizer seam is
// one implementation (cascade-provider.ts), not something the host imports.
//
// The host still owns the VAD today, so it decides the turn end: it calls `activityEnd` and only
// then the provider reports `final`, which is why a final always arrives before the host submits
// the turn to the conversation. `endpointing` says who ends a turn this way; `streamsText` says
// the provider speaks from a stream of text deltas, sentence by sentence.

/** The events a provider reports; the host sets one handler per name it cares about. */
export type VoiceProviderEvents = {
  /** A partial transcript of the turn being collected, possibly resent unchanged. */
  partial(text: string): void;
  /** The turn's final transcript, with the epoch ms its speech started on the provider's clock. */
  final(final: { text: string; speechStartMs: number }): void;
  /** One PCM16 mono 16 kHz chunk of the reply being spoken. */
  audio(pcm: Uint8Array): void;
  /**
   * One sentence of the reply is about to be spoken. The handler may return a promise the provider
   * awaits before synthesizing, so the sentence is recorded before its audio exists.
   */
  spokenText(text: string): void | Promise<void>;
  /** A final never came (the empty-final rule drops the turn) or a spoken sentence failed. */
  error(message: string): void;
  /** The provider is gone: `close` was called and nothing of it reports again. */
  closed(): void;
};

export type VoiceProviderEventName = keyof VoiceProviderEvents;

/** The voice channel: microphone frames in, transcripts out, replies in, audio out. */
export interface VoiceProvider {
  /** One 20 ms PCM16 mono 16 kHz frame, before and during a turn; the provider keeps its own ring. */
  audio(frame: Int16Array): void;
  /** The host's VAD confirmed speech: a turn's listening starts now, from the ring's first syllable. */
  activityStart(): void;
  /** The host's VAD ended the turn: the provider finalizes and reports `final` — or `error`, when
   *  nothing came back and the turn is dropped without a model call. */
  activityEnd(): void;
  /** Set the handler of one event; the host that runs the turn subscribes once per name. */
  on<K extends VoiceProviderEventName>(event: K, handler: VoiceProviderEvents[K]): void;
  /**
   * Speak a reply's text deltas: the provider splits them into sentences, reports each through
   * `spokenText` and its audio through `audio`, and resolves once every queued sentence played out.
   * `interrupted` means the reply was cut — `stop`, a newer `speak`, or a failure — so the owner
   * did not hear it all.
   */
  speak(deltas: AsyncIterable<string>, signal: AbortSignal): Promise<"played" | "interrupted">;
  /** The host cut the spoken reply (a barge-in or the stop button); the provider drops its late audio. */
  stop(): void;
  /** The session is over: the open turn's listening is dropped and its reply never speaks again. */
  close(): void;
  /** Who ends a turn: the host's VAD does, so the host calls `activityEnd` (a provider VAD would not). */
  readonly endpointing: "host" | "provider";
  /** The provider speaks from a stream of text deltas, sentence by sentence, not from whole text. */
  readonly streamsText: boolean;
}
