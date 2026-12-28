// One spoken turn: 20 ms PCM16 frames in, one spoken reply out.
// Caller: channels/page/gateway.ts. VAD -> the voice provider seam (provider.ts; the cascade of STT and TTS
// sits behind it) -> conversation.submit -> the provider speaks the reply's deltas sentence by
// sentence -> playback. Barge-in stops the sound at the owner's first words, never at a sound with
// none (d-noise-1); the work is the conversation's `interrupt` (k-bargein-1); the part heard rides on the next submit (docs/phase-1.md sections 2 and 6). The VAD,
// the barge-in, `interceptFinal`, the heard accounting and `Playback` stay here; no STT or TTS
// module is imported, only `VoiceProvider`.

import type { VoiceEvent, VoiceEventName } from "./events";
import type { Playback, PlaybackAck } from "./playback";
import type { VoiceProvider } from "./provider";
import { EnergyVad } from "./vad";
import { TurnTimer, type TurnTiming, type TurnOutcome } from "./turn-timings";
import { systemClock, type Clock } from "./clock";
import { withWaitLine } from "./with-wait-line";

export type { Clock } from "./clock";

/**
 * The fixed short request submitted on the owner's behalf when a turn cut by a disconnect lost their
 * words (docs/phase-1.md sections 4 and 6). It is a system line, never the owner's own words. An
 * empty final never asks the owner to repeat: it is dropped without a model call (f-quiet).
 */
export const REPEAT_REQUEST =
  "[system] The owner's last utterance could not be transcribed. Ask them briefly to repeat it.";

export type TurnOptions = {
  vad: EnergyVad;
  /** The one voice channel seam: the STT/TTS cascade sits behind it (s-voice-seam). */
  provider: VoiceProvider;
  /** The Turn only reads the reply's deltas, so it asks for `AsyncIterable` and ignores a `TurnStream`'s `ended`. */
  conversation: {
    submit(text: string, options?: { heard?: string }): AsyncIterable<string>;
    abort(): Promise<void>;
    /** Barge-in: the run stops unless a tool call is in flight ("working", k-bargein-1). */
    interrupt(): Promise<"working" | "stopped">;
  };
  playback: Pick<Playback, "begin" | "announcement" | "sentence" | "audio" | "finish" | "stop" | "ack">;
  /** The VAD confirmed speech at this instant: the presence reads it (r-b). */
  onSpeechStart?(atMs: number): void;
  /** The caption panel's events (ui-protocol v1): the STT and reply moments this Turn can see. */
  onVoiceEvent?(event: VoiceEvent): void;
  /** One stage line by name, the channel the rest of `src/voice` uses. */
  onStage?: (stage: string, fields?: Record<string, unknown>) => void;
  /**
   * The final of a turn, before it is submitted: the oral-approval window may eat it ("consumed",
   * the heard text stays pending), replace it with a note, or let it through (s-oral-3).
   */
  interceptFinal?(final: { text: string; speechStartMs: number }): Promise<"pass" | "consumed" | { note: string }>;
  /** The last of a reply's audio left the page: the window re-arms its echo guard. */
  onPlaybackEnd?(atMs: number): void;
  /** The timing row of a finished user turn (s-lat-1); announcements are never timed. */
  onTiming?(timing: TurnTiming): void;
  /**
   * The agent's own wait line (k-filler-1), replies only: when no reply text has arrived `ms`
   * after the submit — the model is still thinking — one random line of the agent's own (`pick`,
   * undefined when the agent wrote none) is spoken ahead of the reply. Absent, or `ms` 0: no wait
   * line.
   */
  waitLine?: { ms: number; pick(): string | undefined };
  clock?: Clock;
};

type Reply = {
  controller: AbortController;
  /** When this reply was submitted; the barge-in line reports the distance to its speech start. */
  startedAtMs: number;
  /** Something of this reply reached the page, so the VAD's stricter playing thresholds apply. */
  playing: boolean;
  /**
   * No more audio of this reply will be sent — its stream ended by itself or failed. Only an ack that
   * covers the audio already sent, or a barge-in, ends the playing state of such a reply.
   */
  ended: boolean;
  /** The audio sent for this reply; the page's ack is whole at or past this many ms. */
  audioMs: number;
  utteranceId: number;
  /** The stopwatch of the user turn this reply answers; an announcement has none. */
  timing?: TurnTimer;
};

/** The finalized turn: its words, or why it has none (the empty final the provider dropped). */
type FinalOutcome = { text: string } | { empty: string };

export class Turn {
  private readonly clock: Clock;
  private reply?: Reply;
  /** The turn being collected: speech started and nothing was submitted yet. */
  private turnOpen = false;
  /** True between a speech start and the VAD's end of turn: `activityStart` fired, `activityEnd` not. */
  private collecting = false;
  private turnId = 0;
  private speechStartedAtMs = 0;
  /** The interim the page last saw this turn; a resent one reaches it once (f-stt). */
  private lastInterim?: string;
  /** Resolved by the provider's `final` — or `error` — of the turn being finalized. */
  private finalWaiter?: (outcome: FinalOutcome) => void;
  /**
   * The barge-in of the open turn, held until its first words (d-noise-1): a sound with no words
   * cuts nothing. A newer turn replaces it.
   */
  private pendingCut?: { reply: Reply; rms: number; speechStartMs: number };
  /** The part of an interrupted reply the owner heard; awaited by the next submit only. */
  private heardPending?: Promise<string>;
  /** The next submit must ask the owner to repeat first (a turn cut by a disconnect). */
  private repeatNext = false;
  /** The stopwatch of the turn being collected (s-lat-1); one per user turn. */
  private timing?: TurnTimer;

  constructor(private readonly options: TurnOptions) {
    this.clock = options.clock ?? systemClock;
    this.subscribe(options.provider);
  }

  /** One 20 ms frame of PCM16 mono 16 kHz from the page or the file driver. */
  onFrame(pcm: Int16Array) {
    this.options.provider.audio(pcm);
    const event = this.options.vad.push(pcm, this.clock.now());
    if (event.speechStart !== undefined) this.startTurn(event.speechStart, event.speechStartRms ?? 0);
    if (event.turnEnd !== undefined) void this.finishTurn();
  }

  /**
   * The page went away. A turn still collecting the owner's words is never submitted half-heard:
   * nothing is submitted, and the next turn starts by asking the owner to repeat.
   */
  onDisconnect() {
    if (this.turnOpen) {
      this.turnOpen = false;
      this.repeatNext = true;
    }
    this.collecting = false;
    this.options.provider.close();
    if (this.reply !== undefined) void this.abortReply(this.reply).catch(() => "");
  }

  /**
   * A `playback_ack` from the page: how much of the utterance really played. A reply with no more
   * audio to send — it ended by itself or failed — stays in the playing state until this says all of
   * that audio played, so the VAD keeps its stricter thresholds and a voice activity in the tail is
   * still a barge-in.
   */
  async onPlaybackAck(ack: PlaybackAck) {
    await this.options.playback.ack(ack);
    const reply = this.reply;
    if (reply !== undefined && reply.ended && ack.utteranceId === reply.utteranceId && ack.playedMs >= reply.audioMs) {
      this.endPlaying(reply);
    }
  }

  /**
   * What the owner and the reply are doing, for the speech scheduler: the owner speaking wins, then
   * any reply whose audio is still being sent or played.
   */
  get activity(): "idle" | "user" | "reply" {
    if (this.turnOpen) return "user";
    return this.reply === undefined ? "idle" : "reply";
  }

  /**
   * Speak a reply this Turn did not submit itself — the scheduler's announcement — through the same
   * provider and Playback path, so a barge-in and the heard text work exactly as for a user turn.
   * `interrupted` means a barge-in cut it or its stream failed: the owner did not hear it all.
   * `notificationIds` are the notifications the announcement speaks: the page is told them before
   * the audio, so it can ack them once it has played out.
   */
  speak(deltas: AsyncIterable<string>, notificationIds?: string[]): Promise<"played" | "interrupted"> {
    return this.speakReply(deltas, notificationIds, "announcement");
  }

  /** Drop everything without a reply; the session is over. */
  close() {
    this.turnOpen = false;
    this.collecting = false;
    this.options.provider.close();
    if (this.reply !== undefined) void this.abortReply(this.reply).catch(() => "");
  }

  /**
   * The page's stop button: the reply stops, the session stays (i13, i21). The part the owner
   * heard rides on the next submit, as after a barge-in; the open turn and the listening are
   * untouched, so the owner can speak again on the same socket.
   */
  stopReply(): void {
    const reply = this.reply;
    if (reply === undefined) return;
    this.heardPending = this.abortReply(reply).catch(() => "");
    this.options.onStage?.("reply_stopped", {
      ms_since_reply_start: this.clock.now() - reply.startedAtMs,
    });
  }

  private startTurn(speechStart: number, rms: number) {
    this.turnId++;
    this.turnOpen = true;
    this.collecting = true;
    this.speechStartedAtMs = speechStart;
    this.timing = new TurnTimer(() => this.clock.now());
    this.options.onSpeechStart?.(speechStart);
    this.lastInterim = undefined;
    // A sound is not yet the owner speaking: the cut waits for this turn's first words (d-noise-1).
    this.pendingCut = this.reply === undefined ? undefined : { reply: this.reply, rms, speechStartMs: speechStart };
    this.options.provider.activityStart();
  }

  /** The open turn has words: its pending barge-in, if any, stops the sound, once per turn. */
  private cutOnWords() {
    const pending = this.pendingCut;
    this.pendingCut = undefined;
    // The reply ended by itself or the stop button cleared it: there is nothing left to cut.
    if (pending === undefined || this.reply !== pending.reply) return;
    const { reply, rms, speechStartMs } = pending;
    // The energy is logged at every trigger: the echo barge-ins of section 6 were inferred from
    // timing alone, so the next hands test needs the number.
    this.options.onStage?.("barge_in", {
      rms,
      ms_since_reply_start: speechStartMs - reply.startedAtMs,
      ms_since_speech_start: this.clock.now() - speechStartMs,
    });
    // The owner speaking stops the sound; what happens to the work is the conversation's (k-bargein-1).
    this.heardPending = this.cutReply(reply).catch(() => "");
    void this.options.conversation.interrupt().then(
      (outcome) => this.options.onStage?.("interrupt", { outcome }),
      (error) => this.options.onStage?.("abort_failed", { message: messageOf(error) }),
    );
  }

  private async finishTurn() {
    if (!this.collecting) return;
    this.collecting = false;
    const turnId = this.turnId;
    // Captured before the await: a barge-in that starts a newer turn must not move this turn's start.
    const speechStartMs = this.speechStartedAtMs;
    // The same capture for the stopwatch: its marks and its finish stay on this turn (s-lat-1).
    const timing = this.timing;
    timing?.vadEnd();
    // The host ends the turn from its VAD, so the provider's final arrives before the submit.
    const outcome = await new Promise<FinalOutcome>((resolve) => {
      this.finalWaiter = resolve;
      this.options.provider.activityEnd();
    });
    // A new turn started, or the page dropped, while the final was still arriving: submit nothing.
    if (this.turnId !== turnId || !this.turnOpen) return;
    this.turnOpen = false;

    // An empty final is always dropped: no repeat request and no model call, whatever its length.
    if ("empty" in outcome) {
      // A sound with no words: the reply plays on and nothing is aborted (d-noise-1).
      const dropped = this.pendingCut;
      this.pendingCut = undefined;
      if (dropped !== undefined) {
        this.options.onStage?.("barge_in_dropped", {
          rms: dropped.rms,
          ms_since_speech_start: this.clock.now() - dropped.speechStartMs,
        });
      }
      this.voice("STT_FAILED", { message: outcome.empty });
      this.emitTiming(timing, "empty");
      return;
    }
    // Words with no interim before them: the cut comes now, before the submit.
    if (outcome.text.trim() !== "") this.cutOnWords();
    this.voice("STT_FINAL", { text: outcome.text });
    timing?.sttFinal();
    const verdict =
      (await this.options.interceptFinal?.({ text: outcome.text, speechStartMs })) ?? "pass";
    // A newer turn started while the interceptor ran: this one is over, whatever it decided.
    if (this.turnId !== turnId) return;
    // Consumed: the window spoke its own line instead; the heard text stays pending for the next turn.
    if (verdict === "consumed") {
      this.emitTiming(timing, "consumed");
      return;
    }
    const heard = await this.takeHeard();
    const body = typeof verdict === "object" ? verdict.note : outcome.text;
    const input = this.repeatNext ? `${REPEAT_REQUEST}\n${body}` : body;
    this.repeatNext = false;
    const outcomeOfReply = await this.speakReply(
      this.options.conversation.submit(input, heard === undefined ? undefined : { heard }),
      undefined,
      "reply",
      timing,
    );
    this.emitTiming(timing, outcomeOfReply === "interrupted" ? "cut" : "replied");
  }

  /** The turn's timing row, if its VAD end was reached: one call per outcome site (s-lat-1). */
  private emitTiming(timing: TurnTimer | undefined, outcome: TurnOutcome) {
    const row = timing?.finish(outcome);
    if (row !== undefined) this.options.onTiming?.(row);
  }

  /** One caption event with this turn's id; the gateway sends it to the page as `{type:"voice"}`. */
  private voice(
    event: VoiceEventName,
    fields: { text?: string; message?: string } = {},
    turnId = this.turnId,
  ) {
    this.options.onVoiceEvent?.({ type: "voice", turnId, event, ...fields });
  }

  /**
   * The provider's events this Turn lives on. Everything of STT and TTS arrives this way, so no
   * module of either is imported; the caption panel and the heard accounting stay here.
   */
  private subscribe(provider: VoiceProvider) {
    // The recognizer resends an interim it already sent, so only a changed text reaches the page.
    provider.on("partial", (text) => {
      // The first interim with words is the proof the owner speaks: the pending barge-in cuts (d-noise-1).
      if (text.trim() !== "") this.cutOnWords();
      if (text === this.lastInterim) return;
      this.lastInterim = text;
      this.voice("STT_PARTIAL", { text });
    });
    provider.on("final", (final) => {
      const waiter = this.finalWaiter;
      if (waiter === undefined) return;
      this.finalWaiter = undefined;
      waiter({ text: final.text });
    });
    provider.on("audio", (pcm) => this.replyAudio(pcm));
    // One sentence of the reply: recorded before its audio exists, so the heard timeline is whole.
    provider.on("spokenText", async (text) => {
      await this.options.playback.sentence(text);
    });
    provider.on("error", (message) => {
      // A final that never came ends the turn being finalized; anything else is a spoken sentence
      // that failed, and the reply never finishes.
      const waiter = this.finalWaiter;
      if (waiter !== undefined) {
        this.finalWaiter = undefined;
        waiter({ empty: message });
        return;
      }
      this.spokenFailed(message);
    });
  }

  /** One chunk of the reply's audio: out to the page, and the VAD knows it is playing. */
  private replyAudio(pcm: Uint8Array) {
    const reply = this.reply;
    // The reply was cleared (stop/abort) while this chunk was in flight: it is not played, and it
    // must not turn the VAD's playing mode on.
    if (reply === undefined || reply.controller.signal.aborted) return;
    if (!reply.playing) {
      // The guard of section 6 counts from the first sound of the reply, not from the submit.
      reply.playing = true;
      this.options.vad.playbackStarted(this.clock.now());
      reply.timing?.firstAudio();
    }
    this.options.playback.audio(pcm);
    this.options.vad.audioSent(pcm.byteLength / BYTES_PER_MS, this.clock.now());
    reply.audioMs += pcm.byteLength / BYTES_PER_MS;
  }

  /**
   * A spoken sentence failed: the sentences behind it do nothing, so one is never skipped over in
   * favour of the next, and the reply never finishes. It stays "playing" until the page acks its
   * audio or the owner barges in.
   */
  private spokenFailed(message: string) {
    const reply = this.reply;
    // An abort is the barge-in, not a failure; an error after the reply is gone reports nothing.
    if (reply === undefined) return;
    reply.ended = true;
    reply.controller.abort();
    this.options.onStage?.("reply_failed", { message });
    this.voice("RESPONSE_FAILED", { message });
  }

  /** The reply: its utterance on the page, then the provider speaking its deltas sentence by sentence. */
  private async speakReply(
    deltas: AsyncIterable<string>,
    notificationIds?: string[],
    // An announcement has no user turn behind it, so the caption events are a reply's only (v1).
    kind: "reply" | "announcement" = "reply",
    // The stopwatch of the user turn this reply answers; an announcement passes none (s-lat-1).
    timing?: TurnTimer,
  ): Promise<"played" | "interrupted"> {
    const reply: Reply = {
      controller: new AbortController(),
      startedAtMs: this.clock.now(),
      playing: false,
      ended: false,
      audioMs: 0,
      utteranceId: 0,
      timing,
    };
    const { signal } = reply.controller;
    this.reply = reply;
    reply.utteranceId = await this.options.playback.begin();
    // Before any of its audio: the page acks what it heard by the utterance it heard it in.
    if (notificationIds !== undefined) this.options.playback.announcement(notificationIds);

    // The provider speaks the deltas and reports each sentence and its audio; whether the owner
    // heard it all is this Turn's own accounting (below), which owns the heard timeline. A reply
    // (never an announcement) may open with one of the agent's own wait lines (k-filler-1).
    const tapped = this.tapReply(deltas, reply, kind);
    const spoken =
      kind === "reply"
        ? withWaitLine(tapped, { wait: this.options.waitLine, signal, clock: this.clock, onStage: this.options.onStage })
        : tapped;
    await this.options.provider.speak(spoken, signal);
    // The barge-in (or a stop) cleared this reply: its audio was cut, so it did not fully play.
    if (this.reply !== reply) return "interrupted";
    // Only a reply whose stream ended by itself finishes: after a failure or a barge-in its last
    // sentence is not whole, and finish() would mark a gap as played-through.
    const whole = !reply.ended;
    if (whole) {
      this.options.playback.finish();
      reply.ended = true;
    }
    // A reply that sent no audio has nothing to play out, so nothing waits for an ack.
    if (!reply.playing) this.endPlaying(reply);
    return whole ? "played" : "interrupted";
  }

  /**
   * The reply's deltas with the caption moments this Turn still owns: the first token and the
   * stream's end. A failure of the stream is reported here and rethrown, so the provider stops its
   * sentence chain on it while the sentences already queued still play.
   */
  private async *tapReply(
    deltas: AsyncIterable<string>,
    reply: Reply,
    kind: "reply" | "announcement",
  ): AsyncGenerator<string> {
    let started = false;
    try {
      for await (const delta of deltas) {
        if (!started && kind === "reply") {
          started = true;
          this.voice("RESPONSE_STARTED");
          reply.timing?.firstToken();
        }
        yield delta;
      }
    } catch (error) {
      if (!reply.controller.signal.aborted) {
        reply.ended = true;
        this.options.onStage?.("reply_failed", { message: messageOf(error) });
        this.voice("RESPONSE_FAILED", { message: messageOf(error) });
      }
      throw error;
    }
    if (kind === "reply" && !reply.controller.signal.aborted) this.voice("STREAM_COMPLETED");
  }

  /** The reply is over: nothing more of it is on the page, so the VAD's normal thresholds return. */
  private endPlaying(reply: Reply) {
    if (this.reply !== reply) return;
    this.reply = undefined;
    this.options.vad.playbackStopped(this.clock.now());
    this.options.onPlaybackEnd?.(this.clock.now());
  }

  /** Stop the page's audio and the spoken reply, nothing of the conversation; resolves with the heard text. */
  private cutReply(reply: Reply): Promise<string> {
    this.reply = undefined;
    reply.controller.abort();
    this.options.provider.stop();
    this.options.vad.playbackStopped(this.clock.now());
    return this.options.playback.stop();
  }

  /** The stop button, `close` and a lost page: the reply is cut, then the conversation's run stops. */
  private abortReply(reply: Reply): Promise<string> {
    const heard = this.cutReply(reply);
    this.options.conversation
      .abort()
      .catch((error) => this.options.onStage?.("abort_failed", { message: messageOf(error) }));
    return heard;
  }

  /** The heard text of the interrupted reply, once, and only when it is not empty. */
  private async takeHeard(): Promise<string | undefined> {
    const pending = this.heardPending;
    if (pending === undefined) return undefined;
    this.heardPending = undefined;
    const heard = await pending;
    return heard.trim() === "" ? undefined : heard;
  }
}

/** PCM16 mono 16 kHz is 32000 bytes per second, so 32 bytes per millisecond; the page's ack is in ms. */
const BYTES_PER_MS = 32;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
