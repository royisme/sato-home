// Proves volume confirmation, end-of-turn hysteresis and playback barge-in guards.
import { expect, test } from "bun:test";
import type { VadConfig } from "../config";
import { EnergyVad, FRAME_SAMPLES } from "./vad";

const thresholds: VadConfig = {
  confirmFrames: 10,
  playingConfirmFrames: 6,
  startRms: 0.02,
  playingStartRms: 0.024,
  offRms: 0.006,
  endOfTurnSilenceMs: 700,
  bargeInGuardMs: 400,
  echoTailMs: 300,
  ackSlackMs: 1000,
  noiseMultiplier: 3,
};

/** One 20 ms frame whose RMS is about `rms`. */
const frame = (rms: number) => new Int16Array(FRAME_SAMPLES).fill(Math.round(rms * 32768));

/** Push frames 20 ms apart and collect the speech starts. */
const pushAll = (vad: EnergyVad, rms: number, count: number, startMs: number) => {
  const starts: number[] = [];
  for (let i = 0; i < count; i++) {
    const event = vad.push(frame(rms), startMs + i * 20);
    if (event.speechStart !== undefined) starts.push(event.speechStart);
  }
  return starts;
};

test("ten loud frames confirm speech and carry the trigger energy", () => {
  // Nine frames (180 ms) are below the 200 ms confirmation, so the tenth is the first start.
  expect(pushAll(new EnergyVad(thresholds), 0.05, 9, 0)).toEqual([]);

  const vad = new EnergyVad(thresholds);
  let start: { speechStart?: number; speechStartRms?: number } = {};
  for (let i = 0; i < 10; i++) {
    const event = vad.push(frame(0.05), i * 20);
    if (event.speechStart !== undefined) start = event;
  }
  expect(start.speechStart).toBe(180);
  expect(start.speechStartRms).toBeCloseTo(0.05, 4);
  expect(vad.inSpeech).toBe(true);
});

test("700 ms of silence after the last loud frame ends the turn", () => {
  const vad = new EnergyVad(thresholds);
  expect(pushAll(vad, 0.05, 10, 0)).toEqual([180]);

  let turnEnd: number | undefined;
  for (let now = 200; now <= 880; now += 20) {
    const event = vad.push(frame(0.001), now);
    if (event.turnEnd !== undefined) turnEnd = event.turnEnd;
  }
  expect(turnEnd).toBe(880);
  expect(vad.inSpeech).toBe(false);
});

test("echo-level frames do not start speech while a reply plays", () => {
  // Between startRms (0.02) and playingStartRms (0.024): speech alone, not over a reply.
  const vad = new EnergyVad(thresholds);
  vad.playbackStarted(0);
  expect(pushAll(vad, 0.022, 30, 1000)).toEqual([]);

  // The same level without playback is speech: the stricter playing threshold is what suppressed it.
  const quiet = new EnergyVad(thresholds);
  expect(pushAll(quiet, 0.022, 10, 0)).toEqual([180]);
});

test("no barge-in in the first 400 ms of a reply, and six frames after it", () => {
  const vad = new EnergyVad(thresholds);
  vad.playbackStarted(0);
  expect(pushAll(vad, 0.05, 20, 0)).toEqual([]);

  const starts = pushAll(vad, 0.05, 6, 400);
  expect(starts).toEqual([500]);
});
