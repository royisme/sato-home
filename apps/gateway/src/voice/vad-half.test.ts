// Half duplex (s-dev-4): a device without echo cancellation never starts a turn while a reply
// plays, nor in the echo tail after it; a device that never acks cannot stay deaf. Fake clock: the
// times are arguments.
import { expect, test } from "bun:test";
import type { VadConfig } from "../config";
import { EnergyVad, FRAME_SAMPLES } from "./vad";

const thresholds: VadConfig = {
  confirmFrames: 10, playingConfirmFrames: 6, startRms: 0.02, playingStartRms: 0.024, offRms: 0.006,
  endOfTurnSilenceMs: 700, bargeInGuardMs: 400, echoTailMs: 300, ackSlackMs: 1000,
  noiseMultiplier: 3,
};
const loud = new Int16Array(FRAME_SAMPLES).fill(Math.round(0.1 * 32768));

/** Loud frames 20 ms apart from `from`; returns the first speech start or undefined. */
function loudRun(vad: EnergyVad, from: number, count = 30): number | undefined {
  for (let i = 0; i < count; i++) {
    const event = vad.push(loud, from + i * 20);
    if (event.speechStart !== undefined) return event.speechStart;
  }
  return undefined;
}

function half() {
  const vad = new EnergyVad(thresholds);
  vad.setHalfDuplex(true);
  return vad;
}

test("half: loud echo during playback starts nothing, full mode lets it barge in", () => {
  const h = half();
  h.playbackStarted(0);
  h.audioSent(2000, 0);
  expect(loudRun(h, 500, 40)).toBeUndefined();
  const full = new EnergyVad(thresholds);
  full.playbackStarted(0);
  expect(loudRun(full, 500, 40)).toBeDefined();
});

test("half: after the reply ends speech is allowed only past the echo tail", () => {
  const vad = half();
  vad.playbackStarted(0);
  vad.audioSent(1000, 0);
  vad.playbackStopped(1000);
  expect(loudRun(vad, 1000, 15)).toBeUndefined(); // 1000..1280, inside the 300 ms tail
  expect(loudRun(vad, 1300, 15)).toBeDefined();
});

test("half: a stop starts the tail too", () => {
  const vad = half();
  vad.playbackStarted(0);
  vad.audioSent(5000, 0);
  vad.playbackStopped(800);
  expect(loudRun(vad, 800, 15)).toBeUndefined();
  expect(loudRun(vad, 1100, 15)).toBeDefined();
});

test("half: a device that never acks is muted only until the estimated end plus the slack", () => {
  const vad = half();
  vad.playbackStarted(0);
  vad.audioSent(2000, 0); // plays until 2000; mute ends at 3000
  expect(loudRun(vad, 2000, 49)).toBeUndefined(); // 2000..2960
  expect(loudRun(vad, 3000, 30)).toBeDefined();
});

test("half: later audio chunks extend the estimate", () => {
  const vad = half();
  vad.playbackStarted(0);
  vad.audioSent(1000, 0);
  vad.audioSent(1000, 500); // sent while the first still plays: ends at 2000
  expect(loudRun(vad, 2000, 49)).toBeUndefined();
});

test("half: muted frames do not teach the noise floor", () => {
  const vad = half();
  vad.playbackStarted(0);
  vad.audioSent(2000, 0);
  for (let i = 0; i < 50; i++) vad.push(new Int16Array(FRAME_SAMPLES).fill(600), 20 * i);
  expect(vad.noiseFloorRms).toBe(0);
});

test("full mode is unchanged by the new calls", () => {
  const vad = new EnergyVad(thresholds);
  vad.audioSent(1000, 0);
  vad.playbackStopped(0);
  expect(loudRun(vad, 10, 15)).toBeDefined();
});
