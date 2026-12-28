// The interim path of one turn (f-stt): the recognizer resends an interim it already sent, so the
// page sees each distinct text once and the stage channel no longer logs every interim result.

import { expect, test } from "bun:test";
import type { Playback } from "./playback";
import { CascadeProvider } from "./cascade-provider";
import type { SttCallbacks } from "./stt";
import type { VoiceEvent } from "./events";
import { Turn, type Clock, type TurnOptions } from "./turn";
import { EnergyVad, FRAME_SAMPLES } from "./vad";

/** One 20 ms frame whose RMS is about `rms`, as turn.test.ts builds its frames. */
const frame = (rms: number) => new Int16Array(FRAME_SAMPLES).fill(Math.round(rms * 32768));

const SPEECH = 0.05;
const SILENCE = 0.0005;

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * The smallest rig these tests need: a real VAD and a real Turn, but STT sessions whose callbacks
 * the test holds, so `onInterim` fires exactly when the test says so. The other seams are no-ops:
 * no turn here waits on a timer, a TTS call or a reply delta.
 */
const makeRig = () => {
  /** The callbacks of every STT session the Turn opened, oldest first. */
  const sessions: SttCallbacks[] = [];
  const stages: string[] = [];
  const events: VoiceEvent[] = [];
  let nowMs = 0;
  const clock: Clock = {
    now: () => nowMs,
    setTimer: () => 0,
    clearTimer: () => {},
  };
  const turn = new Turn({
    vad: new EnergyVad(),
    provider: new CascadeProvider({
      stt: (callbacks) => {
        sessions.push(callbacks);
        return { send: () => {}, end: async () => ({ text: "hello" }), close: () => {} };
      },
      tts: async function* () {},
      now: clock.now,
    }),
    conversation: {
      submit: () => (async function* () {})(),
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
    } satisfies Pick<
      Playback,
      "begin" | "announcement" | "sentence" | "audio" | "finish" | "stop" | "ack"
    >,
    onStage: (stage) => stages.push(stage),
    onVoiceEvent: (event) => events.push(event),
    clock,
  });
  /** Push `count` frames of one level, 20 ms apart, like the page sends them. */
  const push = (rms: number, count: number) => {
    for (let i = 0; i < count; i++) {
      nowMs += 20;
      turn.onFrame(frame(rms));
    }
  };
  return { sessions, stages, events, push };
};

/** The interim texts the page saw, in order. */
const partials = (events: VoiceEvent[]) =>
  events.filter((event) => event.event === "STT_PARTIAL").map((event) => event.text);

test("identical consecutive interims reach the page once and log no stt_interim", () => {
  const rig = makeRig();
  rig.push(SPEECH, 12);
  expect(rig.sessions).toHaveLength(1);
  rig.sessions[0].onInterim("hello");
  rig.sessions[0].onInterim("hello");
  rig.sessions[0].onInterim("hello");
  expect(partials(rig.events)).toEqual(["hello"]);
  expect(rig.stages).not.toContain("stt_interim");
});

test("a changed interim reaches the page again", () => {
  const rig = makeRig();
  rig.push(SPEECH, 12);
  rig.sessions[0].onInterim("hello");
  rig.sessions[0].onInterim("hello there");
  rig.sessions[0].onInterim("hello there");
  expect(partials(rig.events)).toEqual(["hello", "hello there"]);
});

test("a new session after the previous one accepts the same interim text again", async () => {
  const rig = makeRig();
  rig.push(SPEECH, 12);
  rig.sessions[0].onInterim("hello");
  // Silence past the VAD's 700 ms ends the turn; the final arrives and the empty reply finishes.
  rig.push(SILENCE, 40);
  await tick();
  expect(partials(rig.events)).toEqual(["hello"]);

  rig.push(SPEECH, 12);
  expect(rig.sessions).toHaveLength(2);
  rig.sessions[1].onInterim("hello");
  expect(partials(rig.events)).toEqual(["hello", "hello"]);
});
