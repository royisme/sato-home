// The Turn's two thin hooks (s-oral-3): `interceptFinal` sees the final before the submit — it may
// consume it, replace it with a note, or pass it — and `onPlaybackEnd` fires when a reply's audio
// has fully left the page. A minimal rig in the style of turn.test.ts (whose helpers are not
// exported); the full turn behaviour stays there.

import { expect, test } from "bun:test";
import type { Playback } from "./playback";
import type { SttCallbacks, SttTurnLike, Transcript } from "./stt";
import { CascadeProvider } from "./cascade-provider";
import { Turn, type Clock, type TurnOptions } from "./turn";
import { EnergyVad, FRAME_SAMPLES } from "./vad";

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

type Verdict = "pass" | "consumed" | { note: string };

type RigOptions = {
  transcript?: () => Transcript;
  interceptFinal?: (final: { text: string; speechStartMs: number }) => Promise<Verdict>;
};

/** One Turn over fakes: a conversation whose deltas the test pushes, and one-chunk TTS. */
const makeRig = (options: RigOptions = {}) => {
  const submits: { text: string; heard?: string }[] = [];
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let finished = false;
  const conversation: TurnOptions["conversation"] = {
    submit: (text, submitOptions) => {
      submits.push({ text, ...(submitOptions?.heard === undefined ? {} : { heard: submitOptions.heard }) });
      return (async function* () {
        while (true) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (finished) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      })();
    },
    abort: async () => {},
    // As the real `interrupt` with no tool call in flight (agent/conversation.ts): it aborts.
    interrupt: async () => "stopped",
  };
  const playback: Pick<Playback, "begin" | "announcement" | "sentence" | "audio" | "finish" | "stop" | "ack"> = {
    begin: async () => 1,
    announcement: () => {},
    sentence: async () => {},
    audio: () => {},
    finish: () => {},
    stop: async () => "",
    ack: async () => {},
  };
  const speechStarts: number[] = [];
  const playbackEnds: number[] = [];
  const { clock, advance } = makeClock();
  const transcript = options.transcript ?? (() => ({ text: "start the build" }));
  const turn = new Turn({
    vad: new EnergyVad(),
    provider: new CascadeProvider({
      stt: (callbacks: SttCallbacks): SttTurnLike => ({
        send: () => {},
        end: async (spokenMs) => {
          callbacks.onStage?.("stt_end", { spoken_ms: spokenMs });
          return transcript();
        },
        close: () => {},
      }),
      tts: async function* () {
        yield new Uint8Array(320);
      },
      now: clock.now,
    }),
    conversation,
    playback,
    onSpeechStart: (atMs) => speechStarts.push(atMs),
    ...(options.interceptFinal === undefined ? {} : { interceptFinal: options.interceptFinal }),
    onPlaybackEnd: (atMs) => playbackEnds.push(atMs),
    clock,
  });
  const push = (rms: number, count: number) => {
    for (let i = 0; i < count; i++) {
      turn.onFrame(frame(rms));
      advance(20);
    }
  };
  return {
    turn,
    submits,
    speechStarts,
    playbackEnds,
    advance,
    push,
    reply: (text: string) => {
      queue.push(text);
      wake?.();
      wake = undefined;
    },
    endReply: () => {
      finished = true;
      wake?.();
      wake = undefined;
    },
  };
};

const SPEECH = 0.05;
const SILENCE = 0.0005;

/** Speak one whole turn: loud frames, then enough silence for the VAD's 700 ms end of turn. */
const speak = (rig: ReturnType<typeof makeRig>) => {
  rig.push(SPEECH, 12);
  rig.push(SILENCE, 40);
};

test("a consumed final is never submitted", async () => {
  const rig = makeRig({ interceptFinal: async () => "consumed" });
  speak(rig);
  await tick();
  expect(rig.submits).toEqual([]);
});

test("a note is submitted in place of the owner's words", async () => {
  const rig = makeRig({ interceptFinal: async () => ({ note: "N" }) });
  speak(rig);
  await tick();
  expect(rig.submits).toEqual([{ text: "N" }]);
});

test("a pass submits the transcript, and the interceptor sees the turn's VAD speech start", async () => {
  const seen: { text: string; speechStartMs: number }[] = [];
  const rig = makeRig({
    interceptFinal: async (final) => {
      seen.push(final);
      return "pass";
    },
  });
  speak(rig);
  await tick();
  expect(rig.submits).toEqual([{ text: "start the build" }]);
  expect(seen).toEqual([{ text: "start the build", speechStartMs: rig.speechStarts[0] }]);
});

test("onPlaybackEnd fires once after the whole-utterance ack of a reply", async () => {
  const rig = makeRig();
  speak(rig);
  await tick();
  rig.reply("Done.");
  rig.endReply();
  await tick();
  // The whole-utterance ack of the one 10 ms chunk ends the playing state once.
  await rig.turn.onPlaybackAck({ generation: 1, utteranceId: 1, playedMs: 10 });
  expect(rig.playbackEnds).toHaveLength(1);
});

test("a barge-in abort never fires onPlaybackEnd", async () => {
  let finals = 0;
  const rig = makeRig({
    // The barge-in turn's own final is consumed, so no second reply muddies the count.
    interceptFinal: async () => (++finals === 1 ? "pass" : "consumed"),
  });
  speak(rig);
  await tick();
  // The reply plays and its stream stays open: nothing acked it whole.
  rig.reply("Playing now.");
  await tick();

  rig.advance(500);
  rig.push(SPEECH, 12);
  await tick();
  rig.push(SILENCE, 40);
  await tick();
  expect(rig.submits).toHaveLength(1);
  expect(rig.playbackEnds).toHaveLength(0);
});
