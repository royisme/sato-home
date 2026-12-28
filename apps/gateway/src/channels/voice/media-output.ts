// Wraps the room's `ParticipantAudioOutput` so file sounds share the one published audio track
// with agent speech while speech always keeps priority and session state stays speech-only
// (k-devplay-1, step 1). A speech frame the room refuses is dropped with one stage line and never
// reaches the session (d-speechcap-1). A speech frame waits for the media feed's pending capture
// before it reaches the room, so the reply's first syllable is not cut off (d-speechcap-2). While
// the board listens, the sound's frames are lowered by a ramped gain and speech never is
// (d-wakeduck-1). It keeps the last speech segment's finish, so the port can say what the owner
// heard of a cut (d-heardpart-1), and tells the room's reports when it pauses and when a speech segment finishes
// (k-boardstandby-1). Callers: `channels/voice/session.ts` and the tests.

import { voice } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import type { Stage } from "../../ops/log";
import { createFeedMeter, startLagProbe, type FeedWindow } from "./feed-meter";
import type { MediaFrames } from "./media-file";

export type PlayResult =
  | { ok: true; pending?: true; replaced?: string }
  | { ok: false; reason: string };

/** A speech segment's finish: the seconds that played and whether the owner cut it (d-heardpart-1). */
export type SpeechFinish = { played: number; interrupted: boolean };

export type DeviceSound = {
  play(path: string, name: string): Promise<PlayResult>;
  stop(): string | undefined;
  /** The name of the file that plays now, if any (k-devctl-1: the device's card states it). */
  current(): string | undefined;
};

type ActiveSound = {
  name: string;
  frames: MediaFrames;
  stopped: boolean;
  stoppedPromise: Promise<undefined>;
  resolveStopped: () => void;
  unconsumed?: AudioFrame;
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The sound's gain while the duck is on (d-wakeduck-1): 3277/32767, about -20 dB. */
export const DUCK_GAIN = 3277 / 32767;

/**
 * Returns `samples` scaled by a gain that ramps linearly from `from` to `to` across them, rounded
 * and clamped to int16 (d-wakeduck-1, R9). At a gain of 1 to 1 the samples are returned as is.
 */
export function duckGain(samples: Int16Array, from: number, to: number): Int16Array {
  if (from === 1 && to === 1) return samples;
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const gain = samples.length <= 1 ? to : from + ((to - from) * i) / (samples.length - 1);
    const scaled = Math.round(samples[i]! * gain);
    out[i] = scaled > 32767 ? 32767 : scaled < -32768 ? -32768 : scaled;
  }
  return out;
}

/** What the room's reports hear of the output's speech (k-boardstandby-1): the output was paused (LiveKit pauses it on
 * a possible owner sound and resumes the same speech if no owner turn follows), and a speech segment finished. */
export type MediaSpeechHooks = {
  onPause?(): void;
  onSpeechFinished?(): void;
};

/**
 * `voice.AudioOutput` wrapper that feeds sound files when no speech segment is open on `next`,
 * stops and clears media when speech begins, and hides media playback events from `AudioOutput`
 * so `waitForPlayout` and agent speaking state count speech only.
 */
export class MediaOutput extends voice.AudioOutput {
  private readonly next: voice.AudioOutput;
  private readonly onStage?: Stage;
  private readonly onSpeechCut?: () => void;
  private readonly speechHooks?: MediaSpeechHooks;
  private activeSound: ActiveSound | undefined;
  private nextSegment: "idle" | "speech" | "media" = "idle";
  private mediaClearWaiters: Array<() => void> = [];
  private speechEndWaiters: Array<() => void> = [];
  private speechOpen = false;
  private pendingSpeechCount = 0;
  private speechChain: Promise<void> = Promise.resolve();
  private clearingMedia: Promise<void> | undefined;
  private abortWaitingSpeech = false;
  private feedRunning = false;
  // d-speechcap-2 R10: the media feed's capture on `next` that is in flight, as a promise that never
  // rejects. The room refuses a capture issued while another one of it is pending, so a speech
  // frame waits for this one before it goes out.
  private feedCapture: Promise<void> = Promise.resolve();
  // Speech segment state for d-speechcap-1: frames forwarded since the segment opened, whether it
  // began by clearing an open media segment, and whether its first refused frame was logged.
  private speechFrames = 0;
  private speechAfterMedia = false;
  private speechFailLogged = false;
  // d-heardpart-1: the finish of the last speech segment; a media segment's finish never sets it.
  private speechFinish: SpeechFinish | undefined;
  // d-wakeduck-1 R9: whether the sound is lowered, and the gain its last sent frame carried.
  private ducked = false;
  private lastGain = 1;
  // d-feedgap-1: per-sound 10 s send gap and event-loop lag meter.
  private readonly meter = createFeedMeter();

  constructor(next: voice.AudioOutput, onStage?: Stage, onSpeechCut?: () => void, speechHooks?: MediaSpeechHooks) {
    super(next.sampleRate, next, { pause: next.canPause });
    this.next = next;
    this.onStage = onStage;
    this.onSpeechCut = onSpeechCut;
    this.speechHooks = speechHooks;
  }

  current(): string | undefined {
    return this.activeSound?.name;
  }

  /** The last speech segment's finish, or `undefined` before the first (d-heardpart-1). */
  lastSpeech(): SpeechFinish | undefined {
    return this.speechFinish;
  }

  /**
   * Lowers (or restores) the sound's frames (d-wakeduck-1, R9). Speech is never scaled; nothing is
   * started, stopped, cleared or paused, and the state outlives the current sound.
   */
  duck(on: boolean): void {
    if (on === this.ducked) return;
    this.ducked = on;
    try {
      this.onStage?.("media_duck", { on });
    } catch {
      /* stage logging never breaks the duck */
    }
  }

  /**
   * Starts playing `frames` under `name`, replacing any sound already active and returning its
   * name (or `undefined` when nothing was active).
   */
  play(frames: MediaFrames, name: string): string | undefined {
    const replaced = this.stop();
    if (this.nextSegment === "media") {
      void this.clearOpenMedia();
    }
    let resolveStopped!: () => void;
    const stoppedPromise = new Promise<undefined>((resolve) => {
      resolveStopped = () => resolve(undefined);
    });
    this.activeSound = { name, frames, stopped: false, stoppedPromise, resolveStopped };
    this.kickFeed();
    return replaced;
  }

  /**
   * Ends feeding, clears any open media segment on `next`, closes `frames` and returns the name of
   * the stopped sound (or `undefined` when nothing played).
   */
  stop(): string | undefined {
    const sound = this.activeSound;
    if (sound === undefined) return undefined;
    this.activeSound = undefined;
    sound.stopped = true;
    sound.resolveStopped();
    try {
      sound.frames.close();
    } catch {
      /* already closed */
    }
    const window = this.meter.end(performance.now());
    if (window !== undefined) {
      this.logFeedWindow(sound.name, window);
    }
    if (this.nextSegment === "media") {
      void this.clearOpenMedia();
    }
    return sound.name;
  }

  override async captureFrame(frame: AudioFrame): Promise<void> {
    this.speechOpen = true;
    this.pendingSpeechCount += 1;
    this.abortWaitingSpeech = false;
    const op = this.speechChain.then(async () => {
      try {
        if (this.abortWaitingSpeech) {
          this.abortWaitingSpeech = false;
          return;
        }
        const afterMedia = this.nextSegment === "media";
        if (afterMedia) {
          await this.clearOpenMedia();
        }
        // d-speechcap-2 R10: the room refuses a capture issued while the feed's capture of it is
        // still pending, so the speech frame waits for that capture to settle first.
        await this.feedCapture;
        if (this.abortWaitingSpeech) {
          this.abortWaitingSpeech = false;
          return;
        }
        this.nextSegment = "speech";
        this.speechFrames += 1;
        if (this.speechFrames === 1) {
          this.speechAfterMedia = afterMedia;
        }
        await super.captureFrame(frame);
        try {
          await this.next.captureFrame(frame);
        } catch (error) {
          // d-speechcap-1 R8: a refused frame costs that frame only. The segment stays open (the
          // room opened it before the refusal), so the session's flush still ends it.
          if (!this.speechFailLogged) {
            this.speechFailLogged = true;
            try {
              this.onStage?.("speech_capture_failed", {
                message: messageOf(error),
                frame: this.speechFrames,
                afterMedia: this.speechAfterMedia,
                sampleRate: frame.sampleRate,
                channels: frame.channels,
                samples: frame.samplesPerChannel,
                outputRate: this.next.sampleRate,
                pending: this.next.pendingPlayoutSegments,
              });
            } catch {
              /* stage logging never breaks speech recovery */
            }
          }
        }
      } finally {
        this.pendingSpeechCount -= 1;
        if (this.pendingSpeechCount === 0 && this.nextSegment === "idle") {
          this.speechOpen = false;
        }
      }
    });
    this.speechChain = op.catch(() => {});
    return op;
  }

  override flush(): void {
    if (this.pendingSpeechCount > 0 || this.clearingMedia !== undefined) {
      this.speechChain = this.speechChain.then(() => {
        super.flush();
        this.next.flush();
      });
      return;
    }
    super.flush();
    this.next.flush();
  }

  override clearBuffer(): void {
    this.onSpeechCut?.();
    if (this.pendingSpeechCount > 0 && this.nextSegment === "media") {
      // Speech has not reached `next` yet; abort forwarding so media clear does not start speech.
      this.abortWaitingSpeech = true;
      return;
    }
    this.next.clearBuffer();
  }

  override pause(): void {
    this.speechHooks?.onPause?.();
    this.next.pause();
  }

  override resume(): void {
    this.next.resume();
  }

  override onPlaybackStarted(createdAt: number): void {
    if (this.nextSegment === "speech") {
      super.onPlaybackStarted(createdAt);
    }
  }

  override onPlaybackProgressed(ev: voice.PlaybackProgressedEvent): void {
    if (this.nextSegment === "speech") {
      super.onPlaybackProgressed(ev);
    }
  }

  override onPlaybackFinished(ev: voice.PlaybackFinishedEvent): void {
    if (this.nextSegment === "media") {
      this.nextSegment = "idle";
      this.drainWaiters(this.mediaClearWaiters);
      this.kickFeed();
      return;
    }
    if (this.nextSegment === "speech") {
      this.nextSegment = "idle";
      this.speechHooks?.onSpeechFinished?.();
      // d-speechcap-1: the next speech frame opens a fresh segment.
      this.speechFrames = 0;
      this.speechAfterMedia = false;
      this.speechFailLogged = false;
      if (this.pendingSpeechCount === 0) {
        this.speechOpen = false;
        this.drainWaiters(this.speechEndWaiters);
      }
      // d-heardpart-1: the room reports the seconds that played and whether the owner cut them.
      this.speechFinish = { played: ev.playbackPosition, interrupted: ev.interrupted };
      if (ev.interrupted) {
        try {
          this.onStage?.("speech_cut", { played_s: Math.round(ev.playbackPosition * 100) / 100 });
        } catch {
          /* stage logging never breaks the cut */
        }
      }
      super.onPlaybackFinished(ev);
      this.kickFeed();
    }
  }

  private drainWaiters(waiters: Array<() => void>): void {
    for (const resolve of waiters.splice(0)) resolve();
  }

  private clearOpenMedia(): Promise<void> {
    if (this.nextSegment !== "media") return Promise.resolve();
    if (this.clearingMedia === undefined) {
      const wait = new Promise<void>((resolve) => {
        this.mediaClearWaiters.push(resolve);
      }).finally(() => {
        this.clearingMedia = undefined;
      });
      this.clearingMedia = wait;
      try {
        this.next.clearBuffer();
      } catch {
        this.nextSegment = "idle";
        this.drainWaiters(this.mediaClearWaiters);
      }
      // A synchronous fake may emit `playbackFinished` inside `clearBuffer()`.
      if (this.nextSegment !== "media") {
        this.drainWaiters(this.mediaClearWaiters);
        this.clearingMedia = undefined;
        return Promise.resolve();
      }
    }
    return this.clearingMedia ?? Promise.resolve();
  }

  private waitForSpeechEnd(): Promise<void> {
    if (!this.speechOpen && this.nextSegment !== "speech") return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.speechEndWaiters.push(resolve);
    });
  }

  private kickFeed(): void {
    if (this.feedRunning || this.activeSound === undefined || this.speechOpen || this.pendingSpeechCount > 0) {
      return;
    }
    this.feedRunning = true;
    const stopProbe = startLagProbe((ms) => this.meter.lag(ms));
    void this.runFeed().finally(() => {
      stopProbe();
      this.feedRunning = false;
      if (this.activeSound !== undefined && !this.speechOpen && this.pendingSpeechCount === 0) {
        this.kickFeed();
      }
    });
  }

  private logFeedWindow(name: string, window: FeedWindow): void {
    try {
      this.onStage?.("media_feed", { name, ...window });
    } catch {
      /* stage logging never breaks the feed */
    }
  }

  private async runFeed(): Promise<void> {
    this.meter.pause();
    while (true) {
      const sound = this.activeSound;
      if (sound === undefined || sound.stopped || this.speechOpen || this.pendingSpeechCount > 0) return;

      if (this.clearingMedia !== undefined) {
        await this.clearingMedia;
        this.meter.pause();
        continue;
      }
      if (this.nextSegment === "speech") {
        await this.waitForSpeechEnd();
        this.meter.pause();
        continue;
      }

      let frame = sound.unconsumed;
      if (frame !== undefined) {
        sound.unconsumed = undefined;
      } else {
        try {
          frame = await Promise.race([sound.frames.next(), sound.stoppedPromise]);
        } catch (error) {
          this.failSound(sound, error);
          return;
        }
      }

      if (sound.stopped || this.activeSound !== sound) return;
      if (this.speechOpen || this.pendingSpeechCount > 0) {
        if (frame !== undefined) sound.unconsumed = frame;
        return;
      }

      if (frame === undefined) {
        sound.stopped = true;
        try {
          sound.frames.close();
        } catch {
          /* already closed */
        }
        this.activeSound = undefined;
        const window = this.meter.end(performance.now());
        if (window !== undefined) {
          this.logFeedWindow(sound.name, window);
        }
        if (this.nextSegment === "media") {
          this.next.flush();
        }
        return;
      }

      if (this.nextSegment === "idle") {
        this.nextSegment = "media";
      }
      // d-wakeduck-1 R9: only the sound's frames carry the duck's ramp; speech is never scaled.
      const gain = this.ducked ? DUCK_GAIN : 1;
      const sent =
        this.lastGain === 1 && gain === 1
          ? frame
          : new AudioFrame(
              duckGain(frame.data, this.lastGain, gain),
              frame.sampleRate,
              frame.channels,
              frame.samplesPerChannel,
            );
      this.lastGain = gain;
      const window = this.meter.sent(performance.now(), (sent.samplesPerChannel * 1000) / sent.sampleRate);
      if (window !== undefined) {
        this.logFeedWindow(sound.name, window);
      }
      // d-speechcap-2 R10: start the capture, keep it where the speech path can wait for it, then
      // await the capture itself. Both outcomes map to `undefined`: a refused media frame is the
      // feed's own failure (R7) and must never reach the speech path.
      const capture = this.next.captureFrame(sent);
      this.feedCapture = capture.then(
        () => undefined,
        () => undefined,
      );
      try {
        await capture;
      } catch (error) {
        this.failSound(sound, error);
        return;
      }
    }
  }

  private failSound(sound: ActiveSound, error: unknown): void {
    if (sound.stopped || this.activeSound !== sound) return;
    sound.stopped = true;
    sound.resolveStopped();
    this.activeSound = undefined;
    this.meter.end(performance.now());
    try {
      sound.frames.close();
    } catch {
      /* already closed */
    }
    try {
      this.onStage?.("media_failed", { name: sound.name, message: messageOf(error) });
    } catch {
      /* stage logging never breaks media error cleanup */
    }
    if (this.nextSegment !== "media") return;
    const hadOpen = (this.next.pendingPlayoutSegments ?? 0) > 0;
    if (hadOpen) {
      try {
        this.next.clearBuffer();
      } catch {
        this.nextSegment = "idle";
      }
    }
    if ((this.next.pendingPlayoutSegments ?? 0) === 0) {
      this.nextSegment = "idle";
    }
  }
}
