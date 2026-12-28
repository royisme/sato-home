// The wiring of s-lat-1: one TurnTimer per user turn, its marks at the VAD end, the STT final, the
// reply's first delta and first audio, and its outcome row out of `onTiming`. A minimal rig in the
// style of turn-intercept.test.ts; the full turn behaviour stays in turn.test.ts. The fakes move
// the fake clock by the fixed stage latencies below, so every offset asserted is exact.

import { expect, test } from "bun:test";
import type { Playback } from "./playback";
import type { SttCallbacks, SttTurnLike, Transcript } from "./stt";
import { CascadeProvider } from "./cascade-provider";
import { Turn, type Clock, type TurnOptions } from "./turn";
import type { TurnTiming } from "./turn-timings";
import { EnergyVad, FRAME_SAMPLES } from "./vad";

/** The fake final arrives this long after the VAD end; the fake TTS holds its chunk this long. */
const STT_MS = 80;
const TTS_MS = 120;
/** The test waits this long between the submit and the reply's first delta. */
const LLM_MS = 200;

const SPEECH = 0.05;
const SILENCE = 0.0005;

/** One 20 ms frame whose RMS is about `rms`. */
const frame = (rms: number) => new Int16Array(FRAME_SAMPLES).fill(Math.round(rms * 32768));

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A clock the test advances; due timers run in order, so a scheduled call lands on its instant. */
const makeClock = () => {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: Clock = {
    now: () => now,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  };
  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].callback();
    }
    now = target;
  };
  return { clock, advance };
};

/** A conversation whose deltas the test pushes; `abort` ends the open stream like the real one. */
const makeConversation = () => {
  const submits: string[] = [];
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let finished = false;
  let aborted = false;
  const conversation: TurnOptions["conversation"] = {
    submit: (text) => {
      submits.push(text);
      return (async function* () {
        while (true) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (finished || aborted) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      })();
    },
    abort: async () => {
      aborted = true;
      const resolve = wake;
      wake = undefined;
      resolve?.();
    },
    // As the real `interrupt` with no tool call in flight (agent/conversation.ts): it is `abort()`.
    interrupt: async () => {
      await conversation.abort();
      return "stopped";
    },
  };
  const push = (text: string) => {
    queue.push(text);
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };
  const end = () => {
    finished = true;
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };
  return { conversation, submits, push, end };
};

const makeRig = (transcript: () => Transcript) => {
  const conversation = makeConversation();
  const playback: Pick<Playback, "begin" | "announcement" | "sentence" | "audio" | "finish" | "stop" | "ack"> = {
    begin: async () => 1,
    announcement: () => {},
    sentence: async () => {},
    audio: () => {},
    finish: () => {},
    stop: async () => "",
    ack: async () => {},
  };
  const timings: TurnTiming[] = [];
  const { clock, advance } = makeClock();
  /** The open STT session's interim callback: the owner's first words (d-noise-1). */
  let interim: (text: string) => void = () => {};
  const turn = new Turn({
    vad: new EnergyVad(),
    provider: new CascadeProvider({
      stt: (callbacks: SttCallbacks): SttTurnLike => {
        interim = callbacks.onInterim;
        return {
          send: () => {},
          end: async () => {
            advance(STT_MS);
            return transcript();
          },
          close: () => {},
        };
      },
      tts: async function* () {
        advance(TTS_MS);
        yield new Uint8Array(320);
      },
      now: clock.now,
    }),
    conversation: conversation.conversation,
    playback,
    onTiming: (timing) => timings.push(timing),
    clock,
  });
  const push = (rms: number, count: number) => {
    for (let i = 0; i < count; i++) {
      turn.onFrame(frame(rms));
      advance(20);
    }
  };
  /** One whole utterance: loud frames, then enough silence for the VAD's 700 ms end of turn. */
  const speak = () => {
    push(SPEECH, 12);
    push(SILENCE, 40);
  };
  return { turn, timings, advance, push, speak, conversation, words: (text: string) => interim(text) };
};

test("one full turn yields one timing: outcome replied, all three stages set", async () => {
  const rig = makeRig(() => ({ text: "现在几点了" }));
  rig.speak();
  await tick();
  expect(rig.conversation.submits).toEqual(["现在几点了"]);

  rig.advance(LLM_MS);
  rig.conversation.push("现在是十二点。");
  rig.conversation.end();
  await tick();
  await tick();

  expect(rig.timings).toHaveLength(1);
  const timing = rig.timings[0];
  expect(timing.outcome).toBe("replied");
  expect(timing.vadEndMs).toBeGreaterThan(timing.startedAt);
  // The final's offset from the VAD end is positive (the fake STT holds it 80 ms); the gaps
  // between the stages are exact, because only the test's advance and the fake TTS move the clock.
  expect(timing.sttFinalMs).toBeGreaterThan(0);
  expect(timing.llmFirstTokenMs).toBe((timing.sttFinalMs as number) + LLM_MS);
  expect(timing.ttsFirstAudioMs).toBe((timing.llmFirstTokenMs as number) + TTS_MS);
});

test("an empty final yields outcome empty with only the VAD end", async () => {
  const rig = makeRig(() => ({ empty: "dropped", spokenMs: 900 }));
  rig.speak();
  await tick();
  await tick();

  expect(rig.timings).toHaveLength(1);
  const timing = rig.timings[0];
  expect(timing.outcome).toBe("empty");
  expect(timing.vadEndMs).toBeGreaterThan(timing.startedAt);
  expect(timing.sttFinalMs).toBeUndefined();
  expect(timing.llmFirstTokenMs).toBeUndefined();
  expect(timing.ttsFirstAudioMs).toBeUndefined();
});

test("a barge-in during the reply yields outcome cut", async () => {
  const rig = makeRig(() => ({ text: "现在几点了" }));
  rig.speak();
  await tick();
  rig.advance(LLM_MS);
  rig.conversation.push("现在是十二点。");
  await tick();
  // The reply is playing and its stream is still open, so only a barge-in can end it.
  rig.advance(500);
  rig.push(SPEECH, 7);
  rig.words("等一下");
  await tick();
  await tick();

  expect(rig.timings).toHaveLength(1);
  const timing = rig.timings[0];
  expect(timing.outcome).toBe("cut");
  expect(timing.llmFirstTokenMs).toBeDefined();
  expect(timing.ttsFirstAudioMs).toBe((timing.llmFirstTokenMs as number) + TTS_MS);
});
