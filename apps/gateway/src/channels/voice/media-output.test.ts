// Purpose: tests MediaOutput rules R1 to R10 against a fake next AudioOutput that mirrors ParticipantAudioOutput, and the last speech finish a cut reads (d-heardpart-1).

import { describe, expect, test } from "bun:test";
import { initializeLogger, voice } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import type { MediaFrames } from "./media-file";
import { MediaOutput, duckGain } from "./media-output";

initializeLogger({ pretty: false, level: "silent" });

const frame = (tag: number): AudioFrame => {
  const samples = new Int16Array(480);
  samples.fill(tag);
  return new AudioFrame(samples, 24000, 1, 480);
};

// Mirrors `ParticipantAudioOutput` (`node_modules/@livekit/agents/dist/voice/room_io/_output.js:455-571`):
// tracks capturing state via `AudioOutput`, emits `playbackFinished` asynchronously after `flush`/`clearBuffer`
// only when a segment had captured frames (no-op on empty buffer, `_output.js:562-564`).
class FakeNextOutput extends voice.AudioOutput {
  calls: Array<{ op: string; tag?: number }> = [];
  // d-wakeduck-1: every frame that reached the fake, for duck-gain assertions.
  sent: AudioFrame[] = [];
  private segmentActive = false;
  captureError: Error | undefined;
  // d-speechcap-1: refuse frames with these tags as a native source refuses a capture
  // (`rtc-node` `audio_source.cjs:135`) after the segment opened (`_output.js:470-472`).
  rejectTags = new Set<number>();
  holdFinish = false;
  pendingFinish: (() => void) | undefined;
  // d-heardpart-1: the seconds the room reports as played at this segment's finish.
  finishPosition = 0.04;
  // d-speechcap-2: the native source refuses a capture issued while another capture of it is
  // still pending (`rtc-node` `audio_source.cjs:135`), so the fake holds one capture until the
  // room frees it, and records which captures it accepted and which it refused.
  holdCapture = false;
  accepted: number[] = [];
  refused: number[] = [];
  // d-speechcap-2: the fake's capture events in order: `capture:<tag>`, `accept:<tag>`,
  // `refuse:<tag>` and `settle:<tag>`.
  timeline: string[] = [];
  private captureInFlight = false;
  private releaseCapture: (() => void) | undefined;

  constructor() {
    super(24000, undefined, { pause: true });
  }

  override async captureFrame(f: AudioFrame): Promise<void> {
    this.calls.push({ op: "captureFrame", tag: f.data[0] });
    this.sent.push(f);
    this.timeline.push(`capture:${f.data[0]}`);
    await super.captureFrame(f);
    if (this.captureInFlight) {
      // d-speechcap-2: the native source refuses a capture while another one of it is pending.
      this.refused.push(f.data[0]);
      this.timeline.push(`refuse:${f.data[0]}`);
      throw new Error("InvalidState - failed to capture frame");
    }
    if (this.captureError !== undefined) {
      const err = this.captureError;
      this.captureError = undefined;
      throw err;
    }
    if (this.rejectTags.has(f.data[0])) {
      throw new Error("InvalidState - failed to capture frame");
    }
    this.accepted.push(f.data[0]);
    this.timeline.push(`accept:${f.data[0]}`);
    if (this.holdCapture) {
      // d-speechcap-2: the capture stays pending until the room frees it. The hold comes before
      // the segment bookkeeping, so a capture the room frees after `clearBuffer()` neither marks
      // the finished segment active again nor reports a start.
      this.holdCapture = false;
      this.captureInFlight = true;
      await new Promise<void>((resolve) => {
        this.releaseCapture = resolve;
      });
      this.captureInFlight = false;
      this.releaseCapture = undefined;
      this.timeline.push(`settle:${f.data[0]}`);
      return;
    }
    if (!this.segmentActive) {
      this.segmentActive = true;
      this.onPlaybackStarted(Date.now());
    }
  }

  override flush(): void {
    this.calls.push({ op: "flush" });
    super.flush();
    if (!this.segmentActive) return;
    this.scheduleFinish(false);
  }

  override clearBuffer(): void {
    this.calls.push({ op: "clearBuffer" });
    super.flush();
    // d-speechcap-2: the native source frees its pending capture a few ms after `clearQueue()`
    // (0-11 ms in the debugger's repro); the playbackFinished below is scheduled as today.
    this.releaseHeldCapture();
    if (!this.segmentActive && this.pendingPlayoutSegments === 0) return;
    this.scheduleFinish(true);
  }

  override pause(): void {
    this.calls.push({ op: "pause" });
  }

  override resume(): void {
    this.calls.push({ op: "resume" });
  }

  emitProgress(duration = 20): void {
    this.onPlaybackProgressed({ startedAt: 1000, offset: 0, duration });
  }

  finishNow(): void {
    const fn = this.pendingFinish;
    this.pendingFinish = undefined;
    fn?.();
  }

  private scheduleFinish(interrupted: boolean): void {
    const emit = () => {
      this.segmentActive = false;
      this.onPlaybackFinished({ playbackPosition: this.finishPosition, interrupted });
    };
    if (this.holdFinish) {
      this.pendingFinish = emit;
      return;
    }
    queueMicrotask(emit);
  }

  // d-speechcap-2: free the capture the fake holds, as the native source does after
  // `clearQueue()`.
  private releaseHeldCapture(): void {
    const release = this.releaseCapture;
    if (release === undefined) return;
    this.releaseCapture = undefined;
    setTimeout(() => release(), 5);
  }
}

function scriptedFrames(items: Array<number | "hang">): {
  frames: MediaFrames;
  nextCalls: number;
  closed: boolean;
  releaseHang(): void;
} {
  let index = 0;
  let hangResolve: ((f: AudioFrame | undefined) => void) | undefined;
  const state = {
    nextCalls: 0,
    closed: false,
    releaseHang() {
      hangResolve?.(undefined);
      hangResolve = undefined;
    },
    frames: {
      async next(): Promise<AudioFrame | undefined> {
        if (state.closed) return undefined;
        state.nextCalls += 1;
        const item = items[index++];
        if (item === undefined) return undefined;
        if (item === "hang") {
          return await new Promise<AudioFrame | undefined>((resolve) => {
            hangResolve = resolve;
          });
        }
        return frame(item);
      },
      close() {
        state.closed = true;
        hangResolve?.(undefined);
        hangResolve = undefined;
      },
    } satisfies MediaFrames,
  };
  return state;
}

const flushMicrotasks = async (n = 8) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

describe("MediaOutput", () => {
  // Purpose: R1 — when no sound played, speech methods reach next unchanged and in order and playback events bubble unchanged.
  test("R1: speech passes through unchanged and in order with playback events", async () => {
    const next = new FakeNextOutput();
    const out = new MediaOutput(next);
    const events: string[] = [];
    out.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, () => events.push("started"));
    out.on(voice.AudioOutput.EVENT_PLAYBACK_PROGRESSED, (ev) => events.push(`progressed:${ev.duration}`));
    out.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, (ev) => events.push(`finished:${ev.interrupted}`));

    expect(out.canPause).toBe(true);
    await out.captureFrame(frame(1));
    await out.captureFrame(frame(2));
    next.emitProgress(500);
    out.pause();
    out.resume();
    out.flush();
    const finished = await out.waitForPlayout();

    expect(next.calls).toEqual([
      { op: "captureFrame", tag: 1 },
      { op: "captureFrame", tag: 2 },
      { op: "pause" },
      { op: "resume" },
      { op: "flush" },
    ]);
    expect(finished).toEqual({ playbackPosition: 0.04, interrupted: false });
    expect(events).toEqual(["started", "progressed:500", "finished:false"]);

    await out.captureFrame(frame(3));
    out.clearBuffer();
    const cleared = await out.waitForPlayout();
    expect(cleared.interrupted).toBe(true);
    expect(next.calls.at(-1)).toEqual({ op: "clearBuffer" });
  });

  // Purpose: R2 — a speech segment stays open until its playbackFinished arrives, blocking media frames until then.
  test("R2: media frames wait until open speech segment finishes with playbackFinished", async () => {
    const next = new FakeNextOutput();
    next.holdFinish = true;
    const out = new MediaOutput(next);

    await out.captureFrame(frame(10));
    out.flush();

    const stream = scriptedFrames([101, 102]);
    out.play(stream.frames, "rain.mp3");
    await flushMicrotasks();

    // Still open after flush(): no playbackFinished yet, so no media frame may be captured.
    expect(next.calls).toEqual([{ op: "captureFrame", tag: 10 }, { op: "flush" }]);
    expect(stream.nextCalls).toBe(0);

    // Emit speech playbackFinished -> media now feeds.
    next.holdFinish = false;
    next.finishNow();
    await flushMicrotasks(24);

    expect(next.calls).toEqual([
      { op: "captureFrame", tag: 10 },
      { op: "flush" },
      { op: "captureFrame", tag: 101 },
      { op: "captureFrame", tag: 102 },
      { op: "flush" },
    ]);
  });

  // Purpose: R3 — speech interrupting open media stops feeding, calls clearBuffer, waits for media playbackFinished, then forwards speech.
  test("R3: speech during open media clears next buffer, waits for media finish, then sends speech", async () => {
    const next = new FakeNextOutput();
    next.holdFinish = true;
    const out = new MediaOutput(next);

    let feedGate!: () => void;
    let count = 0;
    const stream: MediaFrames = {
      async next() {
        count += 1;
        if (count === 1) return frame(201);
        await new Promise<void>((r) => {
          feedGate = r;
        });
        return frame(202);
      },
      close() {},
    };

    out.play(stream, "wake.mp3");
    await flushMicrotasks();
    expect(next.calls).toEqual([{ op: "captureFrame", tag: 201 }]);

    let speechForwarded = false;
    const speechPromise = out.captureFrame(frame(999)).then(() => {
      speechForwarded = true;
    });
    await flushMicrotasks();

    // ClearBuffer was sent, speech MUST still wait for media's playbackFinished, and frame 202 must NOT enter.
    expect(next.calls).toEqual([
      { op: "captureFrame", tag: 201 },
      { op: "clearBuffer" },
    ]);
    expect(speechForwarded).toBe(false);

    // Unblock stream read: wrapper paused feeding so even releasing frame 202 must not send it during speech.
    feedGate();
    await flushMicrotasks();
    expect(next.calls.some((c) => c.tag === 202)).toBe(false);

    // Media finishes clear -> speech forwards immediately, waiting for nothing else.
    next.finishNow();
    await speechPromise;
    expect(speechForwarded).toBe(true);
    expect(next.calls.at(-1)).toEqual({ op: "captureFrame", tag: 999 });
  });

  // Purpose: R4 — media emits zero playback events to session and leaves captured/pending segment counts at zero.
  test("R4: media playback events and segment counts never reach session waitForPlayout", async () => {
    const next = new FakeNextOutput();
    const out = new MediaOutput(next);
    const events: string[] = [];
    out.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, () => events.push("started"));
    out.on(voice.AudioOutput.EVENT_PLAYBACK_PROGRESSED, () => events.push("progressed"));
    out.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, () => events.push("finished"));

    const stream = scriptedFrames([301]);
    out.play(stream.frames, "chime.wav");
    await flushMicrotasks();
    next.emitProgress(0.01);
    await flushMicrotasks();

    expect(events).toEqual([]);
    expect(out.capturedPlayoutSegments).toBe(0);
    expect(out.pendingPlayoutSegments).toBe(0);
    // Resolves immediately with empty playback state, proving waitForPlayout counts speech only.
    const playout = await out.waitForPlayout();
    expect(playout).toEqual({ playbackPosition: 0, interrupted: false });
  });

  // Purpose: R5 — after speech finishes, media continues from its next unread frame and never replays cleared frames.
  test("R5: media resumes with next unread frame after speech without replaying dropped frames", async () => {
    const next = new FakeNextOutput();
    next.holdFinish = true;
    const out = new MediaOutput(next);

    let step = 0;
    let enteredStep3!: () => void;
    const step3Promise = new Promise<void>((r) => {
      enteredStep3 = r;
    });
    let releaseSecondWait!: () => void;
    const stream: MediaFrames = {
      async next() {
        step += 1;
        if (step === 1) return frame(401);
        if (step === 2) return frame(402);
        if (step === 3) {
          enteredStep3();
          await new Promise<void>((r) => {
            releaseSecondWait = r;
          });
          return frame(403);
        }
        return undefined;
      },
      close() {},
    };

    out.play(stream, "sleep.mp3");
    await step3Promise;
    expect(next.calls.map((c) => c.tag)).toEqual([401, 402]);

    // Speech begins -> 401 and 402 were in next queue and dropped by clearBuffer.
    const speech = out.captureFrame(frame(900));
    await flushMicrotasks();
    next.finishNow(); // finish media clear
    await speech;
    out.flush();
    await flushMicrotasks();

    // Release frame 403 while speech is still active: must hold without sending 403 or replaying 401/402.
    releaseSecondWait();
    await flushMicrotasks();
    expect(next.calls.filter((c) => c.op === "captureFrame").map((c) => c.tag)).toEqual([401, 402, 900]);

    // Speech finishes -> resumes directly with 403, then finishes EOF and flushes.
    next.holdFinish = false;
    next.finishNow();
    await flushMicrotasks(24);
    expect(next.calls.filter((c) => c.op === "captureFrame").map((c) => c.tag)).toEqual([401, 402, 900, 403]);
    expect(next.calls.at(-1)).toEqual({ op: "flush" });
    expect(out.current()).toBeUndefined();
  });

  // Purpose: R6 — play starts & replaces, stop returns name and clears/closes, EOF flushes and clears current().
  test("R6: play replaces running sound, stop returns name or undefined, and EOF clears current", async () => {
    const next = new FakeNextOutput();
    const out = new MediaOutput(next);

    expect(out.current()).toBeUndefined();
    expect(out.stop()).toBeUndefined();

    const s1 = scriptedFrames([501, "hang"]);
    expect(out.play(s1.frames, "first.mp3")).toBeUndefined();
    await flushMicrotasks();
    expect(out.current()).toBe("first.mp3");

    const s2 = scriptedFrames([502, "hang"]);
    expect(out.play(s2.frames, "second.mp3")).toBe("first.mp3");
    expect(s1.closed).toBe(true);
    await flushMicrotasks();
    expect(out.current()).toBe("second.mp3");

    expect(out.stop()).toBe("second.mp3");
    expect(s2.closed).toBe(true);
    expect(out.current()).toBeUndefined();
    expect(out.stop()).toBeUndefined();
    expect(next.calls.some((c) => c.op === "clearBuffer")).toBe(true);

    const s3 = scriptedFrames([503]);
    out.play(s3.frames, "short.wav");
    await flushMicrotasks();
    expect(out.current()).toBeUndefined();
    expect(s3.closed).toBe(true);
    expect(next.calls.at(-1)).toEqual({ op: "flush" });
  });

  // Purpose: d-feedgap-1 — a three-frame sound played to EOF logs one media_feed stage line with name and frames: 3.
  test("d-feedgap-1: playing a three-frame sound to EOF emits one media_feed stage line with frames: 3", async () => {
    const next = new FakeNextOutput();
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const out = new MediaOutput(next, (stage, fields) => stages.push({ stage, fields }));

    const stream = scriptedFrames([701, 702, 703]);
    out.play(stream.frames, "three-frames.wav");
    await flushMicrotasks(24);

    expect(out.current()).toBeUndefined();
    expect(stages).toHaveLength(1);
    expect(stages[0]?.stage).toBe("media_feed");
    expect(stages[0]?.fields).toMatchObject({
      name: "three-frames.wav",
      frames: 3,
      audioMs: 60,
    });
  });

  // Purpose: R7 — an error from next on a media frame ends the sound with stage media_failed and never reaches session.
  test("R7: next error on media frame emits media_failed stage and clears current without throwing to session", async () => {
    const next = new FakeNextOutput();
    next.captureError = new Error("audio queue closed");
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const out = new MediaOutput(next, (stage, fields) => stages.push({ stage, fields }));
    const sessionErrors: unknown[] = [];
    out.on("error", (err) => sessionErrors.push(err));

    const stream = scriptedFrames([601, 602]);
    out.play(stream.frames, "broken.mp3");
    await flushMicrotasks();

    expect(out.current()).toBeUndefined();
    expect(stream.closed).toBe(true);
    expect(stages).toEqual([
      { stage: "media_failed", fields: { name: "broken.mp3", message: "audio queue closed" } },
    ]);
    expect(sessionErrors).toEqual([]);
  });

  // Purpose: R8a — a speech frame the room refuses after media is dropped (one stage line), the
  // reply continues, the session's playout wait resolves, the sound resumes, and no rejection
  // ever reaches the process.
  test("R8a: first speech frame refused after media resolves, logs once, and the sound resumes", async () => {
    const next = new FakeNextOutput();
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const out = new MediaOutput(next, (stage, fields) => stages.push({ stage, fields }));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let feedGate!: () => void;
      let count = 0;
      const stream: MediaFrames = {
        async next() {
          count += 1;
          if (count === 1) return frame(11);
          await new Promise<void>((r) => {
            feedGate = r;
          });
          return frame(12);
        },
        close() {},
      };
      out.play(stream, "white-noise.wav");
      await flushMicrotasks();
      expect(next.calls.map((c) => c.tag)).toEqual([11]); // a media segment is open

      next.captureError = new Error("InvalidState - failed to capture frame");
      await out.captureFrame(frame(1)); // refused by the room; the promise still resolves
      await out.captureFrame(frame(2)); // the reply continues past the refused frame
      expect(next.calls.filter((c) => c.op === "captureFrame").map((c) => c.tag)).toEqual([11, 1, 2]);

      out.flush();
      const playout = await out.waitForPlayout();
      feedGate();
      await flushMicrotasks();
      expect(playout).toEqual({ playbackPosition: 0.04, interrupted: false });
      expect(next.calls.filter((c) => c.op === "captureFrame").map((c) => c.tag)).toEqual([11, 1, 2, 12]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(stages).toEqual([
      {
        stage: "speech_capture_failed",
        fields: {
          message: "InvalidState - failed to capture frame",
          frame: 1,
          afterMedia: true,
          sampleRate: 24000,
          channels: 1,
          samples: 480,
          outputRate: 24000,
          pending: 1,
        },
      },
    ]);
  });

  // Purpose: R8b — only the first refused frame of a speech segment logs a stage line; after the
  // segment's playbackFinished the next segment's first refused frame logs again.
  test("R8b: one stage line per speech segment and the next segment logs again", async () => {
    const next = new FakeNextOutput();
    next.rejectTags = new Set([2, 3, 4]);
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const out = new MediaOutput(next, (stage, fields) => stages.push({ stage, fields }));

    await out.captureFrame(frame(1));
    await out.captureFrame(frame(2)); // refused: the first refusal of this segment
    await out.captureFrame(frame(3)); // refused again: already logged, no second line

    expect(stages).toHaveLength(1);
    expect(stages[0]?.stage).toBe("speech_capture_failed");
    expect(stages[0]?.fields).toMatchObject({ frame: 2, afterMedia: false });

    out.flush();
    await flushMicrotasks(); // the segment's playbackFinished opens a fresh segment
    await out.captureFrame(frame(4)); // refused: the new segment's first frame logs again

    expect(stages).toHaveLength(2);
    expect(stages[1]?.stage).toBe("speech_capture_failed");
    expect(stages[1]?.fields).toMatchObject({ frame: 1, afterMedia: false });
  });

  // Purpose: R9a — duck(true) ramps the sound's frames from full to the duck gain, the next frames
  // sit at the duck gain, and duck(false) ramps them back to unchanged samples; duck itself never
  // stops, clears or pauses anything.
  test("R9a: duck(true) ramps the sound down and duck(false) ramps it back", async () => {
    const next = new FakeNextOutput();
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const out = new MediaOutput(next, (stage, fields) => stages.push({ stage, fields }));

    let release!: () => void;
    let n = 0;
    const stream: MediaFrames = {
      async next() {
        n += 1;
        if (n > 1) {
          await new Promise<void>((r) => {
            release = r;
          });
        }
        return frame(10000);
      },
      close() {},
    };
    out.play(stream, "white-noise.wav");
    await flushMicrotasks();
    expect(next.sent).toHaveLength(1); // full loudness before the duck

    out.duck(true);
    release();
    await flushMicrotasks(); // frame 2 ramps from full to the duck gain
    release();
    await flushMicrotasks(); // frame 3 sits at the duck gain
    out.duck(true); // unchanged: no second stage line
    out.duck(false);
    release();
    await flushMicrotasks(); // frame 4 ramps back to full
    release();
    await flushMicrotasks(); // frame 5 plays unchanged again

    const s = (i: number) => next.sent[i]!.data;
    expect(s(0)[0]).toBe(10000);
    expect(s(0)[479]).toBe(10000);
    expect(s(1)[0]).toBe(10000); // the ramp starts at the last sent gain (full)
    expect(s(1)[479]).toBe(1000); // and reaches the duck gain
    expect(s(2)[0]).toBe(1000);
    expect(s(2)[479]).toBe(1000);
    expect(s(3)[0]).toBe(1000); // the ramp back starts at the duck gain
    expect(s(3)[479]).toBe(10000); // and reaches full
    expect(s(4)[0]).toBe(10000);
    expect(s(4)[479]).toBe(10000);
    expect(stages).toEqual([
      { stage: "media_duck", fields: { on: true } },
      { stage: "media_duck", fields: { on: false } },
    ]);
    expect(next.calls.filter((c) => c.op !== "captureFrame")).toEqual([]); // duck touches nothing else
  });

  // Purpose: R9b — while the duck is on, a speech frame is never scaled and the sound resumes
  // lowered after the speech segment's playbackFinished.
  test("R9b: speech is never scaled and the sound resumes lowered while the duck is on", async () => {
    const next = new FakeNextOutput();
    next.holdFinish = true;
    const out = new MediaOutput(next);

    let release!: () => void;
    let n = 0;
    const stream: MediaFrames = {
      async next() {
        n += 1;
        if (n > 1) {
          await new Promise<void>((r) => {
            release = r;
          });
        }
        return frame(10000);
      },
      close() {},
    };
    out.play(stream, "rain.wav");
    await flushMicrotasks();
    out.duck(true);
    release(); // frame 2 reaches the fake lowered
    await flushMicrotasks();
    expect(next.sent.at(-1)!.data[479]).toBe(1000);

    const speech = out.captureFrame(frame(32000)); // full-scale speech
    await flushMicrotasks();
    next.finishNow(); // the cleared media segment finishes; the speech frame forwards
    await speech;
    next.holdFinish = false;
    out.flush();
    await flushMicrotasks(24); // the speech segment's playbackFinished resumes the feed
    release(); // frame 3 resumes after the speech
    await flushMicrotasks();

    const speechFrame = next.sent.find((f) => f.data[0] === 32000)!;
    expect(speechFrame.data[0]).toBe(32000);
    expect(speechFrame.data[479]).toBe(32000); // speech is never scaled
    expect(next.sent.at(-1)!.data[0]).toBe(1000); // the sound resumes at the duck gain
    expect(next.sent.at(-1)!.data[479]).toBe(1000);
  });

  // Purpose: R9c — the gain function at 1 to 1 returns the same samples, and full-scale samples
  // saturate instead of wrapping.
  test("R9c: duckGain returns the same samples at 1 to 1 and saturates full scale", () => {
    const samples = new Int16Array([10000, -10000, 32767, -32768, 0]);
    expect(duckGain(samples, 1, 1)).toBe(samples);
    expect(duckGain(new Int16Array([32767, -32768]), 2, 2)).toEqual(new Int16Array([32767, -32768]));
    expect(duckGain(new Int16Array([32767, -32768]), 1, 2)).toEqual(new Int16Array([32767, -32768]));
  });

  // Purpose: k-boardlink-1 item 10 — clearBuffer() invokes onSpeechCut once (including the early-return
  // branch when speech waits behind media), while stop() and speech pushing media aside never invoke it.
  test("k-boardlink-1: clearBuffer calls onSpeechCut in both branches, while media stop and speech-over-media do not", async () => {
    const next = new FakeNextOutput();
    next.holdFinish = true;
    let cuts = 0;
    const out = new MediaOutput(next, undefined, () => {
      cuts += 1;
    });

    // 1) Normal clearBuffer calls onSpeechCut once.
    await out.captureFrame(frame(10));
    out.clearBuffer();
    expect(cuts).toBe(1);
    next.finishNow();
    await flushMicrotasks();

    // 2) stop() on a playing sound calls next.clearBuffer() internally, never onSpeechCut.
    const s1 = scriptedFrames([201, "hang"]);
    out.play(s1.frames, "rain.mp3");
    await flushMicrotasks();
    out.stop();
    expect(cuts).toBe(1);
    next.finishNow();
    await flushMicrotasks();

    // 3) Speech pushing a playing sound aside clears media via next.clearBuffer(), never onSpeechCut;
    //    then clearBuffer() while speech waits behind media hits the early-return branch and calls onSpeechCut once.
    const s2 = scriptedFrames([301, "hang"]);
    out.play(s2.frames, "wind.mp3");
    await flushMicrotasks();
    const pendingSpeech = out.captureFrame(frame(900));
    await flushMicrotasks();
    expect(cuts).toBe(1);
    out.clearBuffer();
    expect(cuts).toBe(2);
    next.finishNow();
    await pendingSpeech;
    out.stop();
    next.finishNow();
    await flushMicrotasks();
    expect(cuts).toBe(2);
  });

  // Purpose: k-boardstandby-1 — pause() calls onPause before it reaches next, a speech segment's finish calls
  // onSpeechFinished once, and a media segment's finish never calls it.
  test("k-boardstandby-1: pause calls onPause and only a speech segment's finish calls onSpeechFinished", async () => {
    const next = new FakeNextOutput();
    next.holdFinish = true;
    const hooks: string[] = [];
    const out = new MediaOutput(next, undefined, undefined, {
      onPause: () => hooks.push(`pause:${next.calls.filter((c) => c.op === "pause").length}`),
      onSpeechFinished: () => hooks.push("finished"),
    });

    await out.captureFrame(frame(10));
    out.pause();
    out.resume();
    expect(hooks).toEqual(["pause:0"]);
    out.flush();
    next.finishNow();
    await flushMicrotasks();
    expect(hooks).toEqual(["pause:0", "finished"]);

    const sound = scriptedFrames([401, "hang"]);
    out.play(sound.frames, "rain.mp3");
    await flushMicrotasks();
    out.stop();
    next.finishNow();
    await flushMicrotasks();
    expect(hooks).toEqual(["pause:0", "finished"]);
  });

  // Purpose: d-speechcap-2 R10 — a speech frame that starts while the media feed's capture is
  // still pending waits for that capture, so the room accepts the frame and the reply's first
  // syllable is not cut off.
  test("R10: the first speech frame after a pending media capture waits for it and is accepted", async () => {
    const next = new FakeNextOutput();
    next.holdCapture = true;
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const out = new MediaOutput(next, (stage, fields) => stages.push({ stage, fields }));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const stream = scriptedFrames([11, "hang"]);
      out.play(stream.frames, "white-noise.wav");
      await flushMicrotasks();
      expect(next.accepted).toEqual([11]); // the media capture is pending in the fake

      await out.captureFrame(frame(7)); // the reply's first frame

      expect(stages.filter((s) => s.stage === "speech_capture_failed")).toEqual([]);
      expect(next.refused).toEqual([]);
      expect(next.accepted).toEqual([11, 7]); // the room accepted the frame
      // The media capture settled before the speech frame reached the fake.
      expect(next.timeline.indexOf("settle:11")).toBeLessThan(next.timeline.indexOf("capture:7"));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  // Purpose: d-heardpart-1 — the room's played seconds and cut flag of a speech segment are kept as
  // the last speech finish, a cut logs one speech_cut line, and a segment that ends by itself and a
  // media segment's finish leave that record as the speech segment left it.
  test("d-heardpart-1: lastSpeech keeps a cut speech segment's played seconds and a media finish leaves it", async () => {
    const next = new FakeNextOutput();
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const out = new MediaOutput(next, (stage, fields) => stages.push({ stage, fields }));
    expect(out.lastSpeech()).toBeUndefined();

    next.finishPosition = 2;
    await out.captureFrame(frame(1));
    out.clearBuffer();
    await out.waitForPlayout();
    expect(out.lastSpeech()).toEqual({ played: 2, interrupted: true });
    expect(stages).toEqual([{ stage: "speech_cut", fields: { played_s: 2 } }]);

    next.finishPosition = 3;
    await out.captureFrame(frame(2));
    out.flush();
    await out.waitForPlayout();
    expect(out.lastSpeech()).toEqual({ played: 3, interrupted: false });
    expect(stages).toHaveLength(1); // a segment that ends by itself is no cut

    const speech = out.lastSpeech();
    const stream = scriptedFrames([701]);
    out.play(stream.frames, "chime.wav");
    await flushMicrotasks(24);
    expect(out.lastSpeech()).toBe(speech);
  });
});
