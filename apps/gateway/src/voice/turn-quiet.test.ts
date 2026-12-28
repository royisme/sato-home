// Quiet-room behaviour (f-quiet): a room that is merely noisy must not open a turn, real speech
// still must, and an empty final never submits anything to the conversation.

import { expect, test } from "bun:test";
import type { Playback } from "./playback";
import { CascadeProvider } from "./cascade-provider";
import type { Transcript } from "./stt";
import type { VoiceEvent } from "./events";
import { Turn, type Clock, type TurnOptions } from "./turn";
import { EnergyVad, FRAME_SAMPLES } from "./vad";

/** One 20 ms frame whose RMS is about `rms`, as the page sends them. */
const frame = (rms: number) => new Int16Array(FRAME_SAMPLES).fill(Math.round(rms * 32768));

/** Room noise below the un-gained microphone's startRms (0.004). */
const NOISE = 0.002;
/** Un-gained desk speech above 0.004, which the old 0.02 start bar dropped (d-vad-1). */
const SPEECH = 0.01;
const SILENCE = 0.0005;

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const makeRig = (transcript: (spokenMs: number) => Transcript) => {
  const submits: string[] = [];
  const sessions: { frames: number; ended: boolean }[] = [];
  const events: VoiceEvent[] = [];
  let nowMs = 0;
  // No timer ever fires here: no scheduled call is this file's subject.
  const clock: Clock = { now: () => nowMs, setTimer: () => 0, clearTimer: () => {} };
  const turn = new Turn({
    vad: new EnergyVad(),
    provider: new CascadeProvider({
      stt: () => {
        const session = { frames: 0, ended: false };
        sessions.push(session);
        return {
          send: () => {
            session.frames++;
          },
          end: async (spokenMs) => {
            session.ended = true;
            return transcript(spokenMs);
          },
          close: () => {
            session.ended = true;
          },
        };
      },
      tts: async function* () {},
      now: clock.now,
    }),
    conversation: {
      submit: (text) => {
        submits.push(text);
        return (async function* () {})();
      },
      abort: async () => {},
      interrupt: async () => "stopped",
    } satisfies TurnOptions["conversation"],
    playback: {
      begin: async () => 1,
      announcement: () => {},
      sentence: async () => {},
      audio: () => {},
      finish: () => {},
      stop: async () => "",
      ack: async () => {},
    } satisfies Pick<Playback, "begin" | "announcement" | "sentence" | "audio" | "finish" | "stop" | "ack">,
    onVoiceEvent: (event) => events.push(event),
    clock,
  });
  /** Push `count` frames, 20 ms apart, like the page does. */
  const push = (rms: number, count: number) => {
    for (let i = 0; i < count; i++) {
      nowMs += 20;
      turn.onFrame(frame(rms));
    }
  };
  return { push, submits, sessions, events };
};

test("100 ms of noise does not open a turn or reach the recognizer", async () => {
  const rig = makeRig(() => ({ text: "never" }));
  rig.push(NOISE, 5); // 100 ms below startRms
  rig.push(SILENCE, 40);
  await tick();

  expect(rig.sessions).toHaveLength(0);
  expect(rig.submits).toHaveLength(0);
  expect(rig.events).toHaveLength(0);
});

test("250 ms of speech-level sound opens a turn and submits its words", async () => {
  const rig = makeRig(() => ({ text: "start the build" }));
  rig.push(SPEECH, 13); // 260 ms, past the 200 ms confirmation
  rig.push(SILENCE, 40);
  await tick();

  expect(rig.sessions).toHaveLength(1);
  expect(rig.sessions[0].ended).toBe(true);
  expect(rig.submits).toEqual(["start the build"]);
});

test("an empty 3 s final submits nothing to the conversation", async () => {
  const rig = makeRig(() => ({ empty: "dropped", spokenMs: 3000 }));
  rig.push(SPEECH, 150); // 3 s of speech, then the silence that ends the turn
  rig.push(SILENCE, 40);
  await tick();

  expect(rig.sessions).toHaveLength(1);
  expect(rig.sessions[0].ended).toBe(true);
  expect(rig.submits).toHaveLength(0);
  // The page still gets the failure caption, with the length the empty final had.
  const failed = rig.events.find((event) => event.event === "STT_FAILED");
  expect(failed?.message).toContain("3000 ms (dropped)");
  expect(rig.events.some((event) => event.event === "STT_FINAL")).toBe(false);
});
