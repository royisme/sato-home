// The page's stop button: the reply stops, the session stays (i13, i21); the owner's speech stops
// only the sound and leaves the run to `interrupt` (k-bargein-1), and only once it has words: a
// sound with none cuts nothing (d-noise-1). Caller: `bun test`.
// The rig is the one of turn.test.ts, cut down to what a stop needs.

import { expect, test } from "bun:test";
import type { Playback, PlaybackAck } from "./playback";
import type { SttCallbacks, SttTurnLike, Transcript } from "./stt";
import { CascadeProvider } from "./cascade-provider";
import { Turn, type Clock, type TurnOptions } from "./turn";
import { EnergyVad, FRAME_SAMPLES } from "./vad";

/** One 20 ms frame whose RMS is about `rms`. */
const frame = (rms: number) => new Int16Array(FRAME_SAMPLES).fill(Math.round(rms * 32768));

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A clock the test advances; a scheduled call is a plain call at its instant. */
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

/** A conversation whose reply stays open until the test pushes to it or ends it. */
const makeConversation = () => {
  const submits: { text: string; heard?: string }[] = [];
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let finished = false;
  let aborts = 0;
  let interrupts = 0;
  const conversation: TurnOptions["conversation"] = {
    submit: (text, options) => {
      submits.push(options?.heard === undefined ? { text } : { text, heard: options.heard });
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
    abort: async () => {
      aborts++;
    },
    // As the real `interrupt` while a tool call runs (agent/conversation.ts): nothing changes, the
    // open stream goes on, and it resolves "working".
    interrupt: async () => {
      interrupts++;
      return "working";
    },
  };
  const push = (text: string) => {
    queue.push(text);
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };
  /** Every reply's stream ends once its queued deltas are out. */
  const end = () => {
    finished = true;
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };
  return { conversation, submits, push, end, aborts: () => aborts, interrupts: () => interrupts };
};

/** A playback that counts its calls; `stop` hands back the heard text. */
const makePlayback = (heard: string) => {
  const calls = { begin: 0, sentences: [] as string[], audio: [] as number[], finish: 0, stop: 0 };
  const playback: Pick<Playback, "begin" | "announcement" | "sentence" | "audio" | "finish" | "stop" | "ack"> = {
    begin: async () => {
      calls.begin++;
      return 1;
    },
    announcement: () => {},
    sentence: async (text) => {
      calls.sentences.push(text);
    },
    audio: (pcm) => {
      calls.audio.push(pcm.byteLength);
    },
    finish: () => {
      calls.finish++;
    },
    stop: async () => {
      calls.stop++;
      return heard;
    },
    ack: async (_ack: PlaybackAck) => {},
  };
  return { playback, calls };
};

/** `interim` is the recognizer's interim transcript of the session. */
type FakeSttTurn = SttTurnLike & { frames: Int16Array[]; closed: boolean; interim(text: string): void };

const makeStt = (transcript: () => Transcript) => {
  const turns: FakeSttTurn[] = [];
  const factory = (callbacks: SttCallbacks): SttTurnLike => {
    const turn: FakeSttTurn = {
      frames: [],
      closed: false,
      interim: callbacks.onInterim,
      send: (pcm) => {
        turn.frames.push(pcm);
      },
      end: async () => transcript(),
      close: () => {
        turn.closed = true;
      },
    };
    turns.push(turn);
    return turn;
  };
  return { factory, turns };
};

const makeRig = (options: { transcript?: () => Transcript; heard?: string } = {}) => {
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const { clock, advance } = makeClock();
  const conversation = makeConversation();
  const playback = makePlayback(options.heard ?? "");
  const stt = makeStt(options.transcript ?? (() => ({ text: "start the build" })));
  const turn = new Turn({
    vad: new EnergyVad(),
    provider: new CascadeProvider({
      stt: stt.factory,
      tts: async function* () {
        yield new Uint8Array(320);
      },
      now: clock.now,
    }),
    conversation: conversation.conversation,
    playback: playback.playback,
    onStage: (stage, fields) => stages.push({ stage, fields }),
    clock,
  });
  /** Push `count` frames, 20 ms apart, and run the timers they pass. */
  const push = (rms: number, count: number) => {
    for (let i = 0; i < count; i++) {
      turn.onFrame(frame(rms));
      advance(20);
    }
  };
  return {
    turn,
    stages,
    advance,
    push,
    conversation,
    playback: playback.calls,
    stt,
  };
};

const SPEECH = 0.05;
const SILENCE = 0.0005;

/** Speak one whole turn: loud frames, then enough silence for the VAD's 700 ms end of turn. */
const speak = (rig: ReturnType<typeof makeRig>) => {
  rig.push(SPEECH, 12);
  rig.push(SILENCE, 40);
};

test("the stop button stops the reply: the page stops and the model aborts, and the session stays", async () => {
  let turns = 0;
  const rig = makeRig({
    heard: "Starting it now.",
    transcript: () => (++turns === 1 ? { text: "start the build" } : { text: "never mind" }),
  });
  speak(rig);
  await tick();
  expect(rig.conversation.submits).toEqual([{ text: "start the build" }]);

  // The reply is playing when the stop lands.
  rig.conversation.push("Starting it now.");
  await tick();
  expect(rig.playback.audio.length).toBeGreaterThan(0);

  rig.turn.stopReply();
  await tick();

  // The page's audio stops and the model's stream is aborted, once each.
  expect(rig.playback.stop).toBe(1);
  expect(rig.conversation.aborts()).toBe(1);
  expect(rig.stages.filter((entry) => entry.stage === "reply_stopped")).toHaveLength(1);
  // The session is not over: the STT session was not closed either.
  expect(rig.stt.turns[0]!.closed).toBe(false);

  // The owner speaks again on the same turn: the heard text of the stopped reply rides along.
  speak(rig);
  await tick();
  expect(rig.stt.turns).toHaveLength(2);
  expect(rig.conversation.submits[1]).toEqual({ text: "never mind", heard: "Starting it now." });
});

test("speech during a reply stops the sound and interrupts, never aborts; the next submit carries the heard text", async () => {
  let turns = 0;
  const rig = makeRig({
    heard: "Searching now.",
    transcript: () => (++turns === 1 ? { text: "search the weather" } : { text: "and costco too" }),
  });
  speak(rig);
  await tick();
  rig.conversation.push("Searching now.");
  await tick();
  expect(rig.playback.audio.length).toBeGreaterThan(0);

  // The owner speaks over the reply, past the 400 ms guard from its first sound: the sound stops
  // once, the run is left to `interrupt`.
  rig.advance(500);
  speak(rig);
  await tick();
  expect(rig.playback.stop).toBe(1);
  expect(rig.conversation.interrupts()).toBe(1);
  expect(rig.conversation.aborts()).toBe(0);
  expect(rig.stages.filter((entry) => entry.stage === "barge_in")).toHaveLength(1);
  expect(rig.stages.find((entry) => entry.stage === "interrupt")?.fields).toEqual({ outcome: "working" });
  expect(rig.conversation.submits[1]).toEqual({ text: "and costco too", heard: "Searching now." });

  // The stop button still stops the run.
  rig.conversation.push("Both answers.");
  await tick();
  rig.turn.stopReply();
  await tick();
  expect(rig.conversation.aborts()).toBe(1);
  expect(rig.conversation.interrupts()).toBe(1);
});

/** The owner asked, and the reply is playing with its stream still open. */
const replyPlaying = async (rig: ReturnType<typeof makeRig>) => {
  speak(rig);
  await tick();
  rig.conversation.push("Searching now.");
  await tick();
  expect(rig.playback.audio.length).toBeGreaterThan(0);
  // Past the 400 ms guard from the reply's first sound, so the owner's sound is a speech start.
  rig.advance(500);
};

const bargeIns = (rig: ReturnType<typeof makeRig>) => rig.stages.filter((entry) => entry.stage === "barge_in");

test("(a) the cut comes at the first interim with words, not at the speech start", async () => {
  let turns = 0;
  const rig = makeRig({
    heard: "Searching now.",
    transcript: () => (++turns === 1 ? { text: "search the weather" } : { text: "and costco too" }),
  });
  await replyPlaying(rig);

  rig.push(SPEECH, 12);
  await tick();
  expect(rig.stt.turns).toHaveLength(2);
  // Speech started and an interim of blanks came: no words yet, so the reply plays on.
  rig.stt.turns[1]!.interim("  ");
  await tick();
  expect(rig.playback.stop).toBe(0);
  expect(rig.conversation.interrupts()).toBe(0);

  rig.advance(300);
  rig.stt.turns[1]!.interim("and");
  await tick();
  expect(rig.playback.stop).toBe(1);
  expect(rig.conversation.interrupts()).toBe(1);
  expect(bargeIns(rig)).toHaveLength(1);
  expect(bargeIns(rig)[0]!.fields?.ms_since_speech_start).toBeGreaterThanOrEqual(300);

  // A later interim cuts nothing more; the submit carries the heard text.
  rig.stt.turns[1]!.interim("and costco");
  rig.push(SILENCE, 40);
  await tick();
  expect(rig.playback.stop).toBe(1);
  expect(bargeIns(rig)).toHaveLength(1);
  expect(rig.conversation.submits[1]).toEqual({ text: "and costco too", heard: "Searching now." });
});

test("(b) a sound with no words cuts nothing: the reply plays on and the next submit carries no heard text", async () => {
  let turns = 0;
  const rig = makeRig({
    heard: "Searching now.",
    transcript: () => (++turns === 2 ? { empty: "dropped", spokenMs: 300 } : { text: "search the weather" }),
  });
  await replyPlaying(rig);

  // A cough over the reply: speech starts, and the turn ends with an empty final.
  speak(rig);
  await tick();
  expect(bargeIns(rig)).toHaveLength(0);
  expect(rig.stages.find((entry) => entry.stage === "barge_in_dropped")?.fields).toEqual({
    rms: expect.any(Number),
    ms_since_speech_start: expect.any(Number),
  });

  // The reply's deltas keep reaching the provider; nothing was stopped, interrupted or aborted.
  rig.conversation.push(" It is sunny.");
  await tick();
  expect(rig.playback.sentences).toEqual(["Searching now.", "It is sunny."]);
  expect(rig.playback.stop).toBe(0);
  expect(rig.conversation.interrupts()).toBe(0);
  expect(rig.conversation.aborts()).toBe(0);

  // The reply ends and plays out; the owner's next turn carries no heard text.
  rig.conversation.end();
  await tick();
  await rig.turn.onPlaybackAck({ generation: 1, utteranceId: 1, playedMs: 1000 });
  speak(rig);
  await tick();
  expect(rig.playback.stop).toBe(0);
  expect(rig.conversation.submits[1]).toEqual({ text: "search the weather" });
});

test("(c) words with no interim cut the reply at the final, before the submit that carries the heard text", async () => {
  let turns = 0;
  const rig = makeRig({
    heard: "Searching now.",
    transcript: () => (++turns === 1 ? { text: "search the weather" } : { text: "and costco too" }),
  });
  await replyPlaying(rig);

  rig.push(SPEECH, 12);
  await tick();
  expect(rig.playback.stop).toBe(0);

  rig.push(SILENCE, 40);
  await tick();
  expect(rig.playback.stop).toBe(1);
  expect(bargeIns(rig)).toHaveLength(1);
  // The heard text exists only once the page's sound was stopped, so the cut came first.
  expect(rig.conversation.submits[1]).toEqual({ text: "and costco too", heard: "Searching now." });
});

test("a stop with no reply calls nothing", async () => {
  const rig = makeRig();
  rig.turn.stopReply();
  await tick();
  expect(rig.playback.stop).toBe(0);
  expect(rig.conversation.aborts()).toBe(0);
  expect(rig.stages.filter((entry) => entry.stage === "reply_stopped")).toHaveLength(0);
});
