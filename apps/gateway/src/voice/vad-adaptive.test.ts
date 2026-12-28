// d-vad-1: the bucketed minimum learns steady room noise without learning short speech or playback.

import { expect, test } from "bun:test";
import type { VadConfig } from "../config";
import { EnergyVad, FRAME_SAMPLES } from "./vad";

const thresholds: VadConfig = {
  confirmFrames: 10,
  playingConfirmFrames: 6,
  startRms: 0.004,
  playingStartRms: 0.012,
  offRms: 0.0015,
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

/** Below the un-gained start bar; its lifted start threshold is about 0.009. */
const ROOM = 0.003;
/** Four times the room floor: speech clears the lifted start threshold. */
const SPEECH = 0.012;

test("the floor starts at 0 and seeds itself after the first 100 ms quiet bucket, not on loud speech from t = 0", () => {
  const vad = new EnergyVad(thresholds);
  expect(vad.noiseFloorRms).toBe(0);
  pushAll(vad, ROOM, 5, 0);
  expect(vad.noiseFloorRms).toBe(0);
  vad.push(frame(ROOM), 100);
  expect(vad.noiseFloorRms).toBeCloseTo(ROOM, 4);

  const loud = new EnergyVad(thresholds);
  expect(pushAll(loud, SPEECH, 200, 0)).toEqual([180]);
  expect(loud.noiseFloorRms).toBe(0);
});

test("a quiet room below startRms (0.003) lifts the bar to 0.009 after 100 ms, so a 0.006 hum no longer opens a turn", () => {
  expect(pushAll(new EnergyVad(thresholds), 0.006, 10, 0)).toEqual([180]);
  const vad = new EnergyVad(thresholds);
  expect(pushAll(vad, ROOM, 6, 0)).toEqual([]);
  expect(vad.noiseFloorRms * thresholds.noiseMultiplier).toBeCloseTo(0.009, 4);
  expect(pushAll(vad, 0.006, 100, 120)).toEqual([]);
  expect(vad.inSpeech).toBe(false);
});

test("a steady hum at or above startRms (0.015) raises the floor after 5 s, ends its initial turn, and stops opening another (i77)", () => {
  const vad = new EnergyVad(thresholds);
  expect(pushAll(vad, 0.015, 250, 0)).toEqual([180]);
  expect(vad.noiseFloorRms).toBe(0);
  vad.push(frame(0.015), 5000);
  expect(vad.noiseFloorRms).toBeCloseTo(0.015, 4);
  expect(vad.inSpeech).toBe(true);

  const ends: number[] = [];
  for (let now = 5020; now <= 6000; now += 20) {
    const event = vad.push(frame(0.015), now);
    if (event.turnEnd !== undefined) ends.push(event.turnEnd);
    expect(event.speechStart).toBeUndefined();
  }
  expect(ends).toEqual([5680]);
  expect(vad.inSpeech).toBe(false);
  expect(pushAll(vad, 0.015, 300, 6020)).toEqual([]);
  expect(vad.noiseFloorRms).toBeCloseTo(0.015, 4);
});

test("speech four times the room floor still opens a turn", () => {
  const vad = new EnergyVad(thresholds);
  expect(pushAll(vad, ROOM, 6, 0)).toEqual([]);
  expect(pushAll(vad, SPEECH, 10, 120)).toEqual([300]);
  expect(vad.inSpeech).toBe(true);
});

test("speech with or without pauses never raises a floor seeded by a quiet bucket", () => {
  for (const pauses of [false, true]) {
    const vad = new EnergyVad(thresholds);
    pushAll(vad, ROOM, 6, 0);
    const room = vad.noiseFloorRms;
    // Four seconds keeps the seed inside the five-second window, even without a pause.
    for (let i = 0; i < 200; i++) {
      vad.push(frame(pauses && i % 25 === 24 ? ROOM : SPEECH), 120 + i * 20);
      expect(vad.noiseFloorRms).toBe(room);
    }
    expect(vad.inSpeech).toBe(true);
  }
});

test("a talker the lifted threshold just misses cannot ratchet the floor up while a quiet bucket stays in the 5 s window", () => {
  const vad = new EnergyVad(thresholds);
  pushAll(vad, ROOM, 6, 0);
  expect(pushAll(vad, 0.008, 200, 120)).toEqual([]);
  expect(vad.noiseFloorRms).toBeCloseTo(ROOM, 4);
  expect(pushAll(vad, SPEECH, 10, 4120)).toEqual([4300]);
});

test("a reply playing neither raises the floor nor barges in below the lifted start", () => {
  const vad = new EnergyVad(thresholds);
  // A learned 0.005 hum lifts the playing start above its hard minimum, to about 0.015.
  pushAll(vad, 0.005, 300, 0);
  expect(vad.inSpeech).toBe(false);
  expect(vad.noiseFloorRms).toBeCloseTo(0.005, 4);
  // An unfinished quiet bucket must not leak through the playback boundary.
  vad.push(frame(0.001), 5990);
  vad.playbackStarted(6000);
  expect(pushAll(vad, 0.013, 300, 6400)).toEqual([]);
  expect(vad.noiseFloorRms).toBeCloseTo(0.005, 4);
  vad.playbackStopped(12400);
  pushAll(vad, 0.005, 6, 12400);
  expect(vad.noiseFloorRms).toBeCloseTo(0.005, 4);
});
