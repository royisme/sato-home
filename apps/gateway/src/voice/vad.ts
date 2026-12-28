// One adaptive volume gate with hysteresis: speech start (for barge-in) and end of turn.
// Called by Turn; tests supply thresholds and frame timestamps, with no classifier to replace.
// Playback-aware: while a reply plays, a start needs a higher level and six loud frames;
// the first bargeInGuardMs never starts one. Thresholds in config.ts remain [proposed].
//
// d-vad-1: ported from pika's silence_suppression.rs, the floor is the minimum of fifty
// 100 ms bucket minima. A quiet bucket seeds it immediately; a steady hum above startRms
// must fill the five-second window first. Speech cannot lift it while a quiet bucket remains.
// Playback and half-duplex mute leave the floor untouched and discard the in-flight bucket.
// The configured un-gained microphone levels stay hard minimum bars; volume alone decides.

import { config, type VadConfig } from "../config";

/** Frame length the page and the file driver send (20 ms at 16 kHz). */
export const FRAME_SAMPLES = 320;

/** Each finished bucket retains its quietest frame, not its speech peaks. */
const FLOOR_BUCKET_MS = 100;
/** Fifty 100 ms buckets retain five seconds of room minima (d-vad-1). */
const FLOOR_BUCKETS = 50;

export interface VadEvent {
  /** Set when speech starts: the timestamp of the frame that completed the confirmation. */
  speechStart?: number;
  /** RMS of that frame; the gateway logs it at every trigger (section 6). */
  speechStartRms?: number;
  /** Set when the silence after speech is long enough to end the turn. */
  turnEnd?: number;
}

export class EnergyVad {
  private speaking = false;
  private speechStartedAt = 0;
  private lastLoudAt = 0;
  private loudFrames = 0;
  /** Five-second bucketed minimum, 0 until a quiet bucket or a full window arrives. */
  private noiseFloor = 0;
  private floorBuckets: number[] = [];
  private bucketMin = Infinity;
  private bucketStartedAt?: number;
  /** When the reply now playing started, or undefined when nothing plays. */
  private playbackStartedAtMs?: number;

  /** Half duplex (s-dev-4): the device has no echo cancellation, so no turn starts while a reply plays. */
  private half = false;
  /** Estimated end of the audio sent so far, from `audioSent`; the acks only confirm it late. */
  private playEnd = 0;
  /** Half mode: no start before this time (the room echo after a reply ends or is stopped). */
  private mutedUntil = 0;

  /** RMS of the last frame, for diagnostics. */
  lastRms = 0;

  constructor(private readonly thresholds: VadConfig = config.voice.vad) {}

  /** A reply started playing at `nowMs`: starts get stricter until it stops. */
  playbackStarted(nowMs: number) {
    this.playbackStartedAtMs = nowMs;
    this.playEnd = nowMs;
    this.loudFrames = 0;
  }

  /** Half duplex on or off; full (the default) is the page's behaviour. */
  setHalfDuplex(on: boolean) {
    this.half = on;
  }

  /** `ms` of reply audio went to the device at `nowMs`: moves the estimated end of playback. */
  audioSent(ms: number, nowMs: number) {
    this.playEnd = Math.max(this.playEnd, nowMs) + ms;
  }

  /** The reply ended or was stopped; in half mode the echo tail keeps the microphone muted a while. */
  playbackStopped(nowMs?: number) {
    this.playbackStartedAtMs = undefined;
    this.loudFrames = 0;
    if (this.half && nowMs !== undefined) this.mutedUntil = nowMs + this.thresholds.echoTailMs;
  }

  /**
   * Half mode: muted while the reply plays (until the estimated end plus the ack slack, so a device
   * that never acks cannot stay deaf) and for the echo tail after it.
   */
  private muted(nowMs: number): boolean {
    if (!this.half) return false;
    const playing = this.playbackStartedAtMs !== undefined && nowMs < this.playEnd + this.thresholds.ackSlackMs;
    return playing || nowMs < this.mutedUntil;
  }

  /** The ambient level the start thresholds are currently lifted by, for diagnostics. */
  get noiseFloorRms() {
    return this.noiseFloor;
  }

  /** Push one frame of PCM16 mono; returns the events this frame produced. */
  push(pcm: Int16Array, nowMs: number): VadEvent {
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) sum += (pcm[i] / 32768) ** 2;
    const rms = Math.sqrt(sum / Math.max(1, pcm.length));
    this.lastRms = rms;

    const playingSince = this.playbackStartedAtMs;
    if (this.muted(nowMs) || playingSince !== undefined) {
      this.bucketMin = Infinity;
      this.bucketStartedAt = undefined;
    } else {
      this.adaptFloor(rms, nowMs);
    }
    if (!this.speaking) {
      if (this.muted(nowMs)) {
        // Half mode: this frame is the device's own echo; it starts nothing and teaches the floor nothing.
        this.loudFrames = 0;
        return {};
      }
      const confirmFrames = playingSince === undefined ? this.thresholds.confirmFrames : this.thresholds.playingConfirmFrames;
      const guarded = playingSince !== undefined && nowMs - playingSince < this.thresholds.bargeInGuardMs;
      const loud = !guarded && rms >= this.startThreshold(playingSince === undefined);
      if (loud) {
        this.loudFrames++;
        if (this.loudFrames >= confirmFrames) {
          this.speaking = true;
          this.speechStartedAt = nowMs;
          this.lastLoudAt = nowMs;
          this.loudFrames = 0;
          return { speechStart: nowMs, speechStartRms: rms };
        }
      } else {
        this.loudFrames = 0;
      }
      return {};
    }

    const offThreshold = Math.max(this.thresholds.offRms, this.noiseFloor * 2);
    if (rms >= offThreshold) {
      this.lastLoudAt = nowMs;
      return {};
    }
    if (nowMs - this.lastLoudAt >= this.thresholds.endOfTurnSilenceMs) {
      this.speaking = false;
      this.loudFrames = 0;
      return { turnEnd: nowMs };
    }
    return {};
  }

  /** Where a start sits: the configured level, lifted by the ambient estimate. */
  private startThreshold(alone: boolean) {
    const configured = alone ? this.thresholds.startRms : this.thresholds.playingStartRms;
    return Math.max(configured, this.noiseFloor * this.thresholds.noiseMultiplier);
  }

  /**
   * Track every unmuted, non-playback frame, including speech (pika, d-vad-1). Quiet buckets
   * update the floor after 100 ms; louder minima need the full five-second window so startup
   * speech cannot seed it. A quiet bucket protects against speech until it ages out.
   */
  private adaptFloor(rms: number, nowMs: number) {
    if (this.bucketStartedAt === undefined) this.bucketStartedAt = nowMs;
    if (rms < this.bucketMin) this.bucketMin = rms;
    if (nowMs - this.bucketStartedAt < FLOOR_BUCKET_MS) return;
    this.floorBuckets.push(this.bucketMin);
    if (this.floorBuckets.length > FLOOR_BUCKETS) this.floorBuckets.shift();
    this.bucketMin = Infinity;
    this.bucketStartedAt = nowMs;
    const min = Math.min(...this.floorBuckets);
    if (min < this.thresholds.startRms || this.floorBuckets.length === FLOOR_BUCKETS) this.noiseFloor = min;
  }

  /** True while the VAD thinks the owner is speaking. */
  get inSpeech() {
    return this.speaking;
  }

  /** Timestamp of the current speech start (0 when not speaking). */
  get speechStartedAtMs() {
    return this.speechStartedAt;
  }
}
