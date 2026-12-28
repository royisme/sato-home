// Proves turn delivery, playback acknowledgements, barge-in and abort handling with fake providers.
import { expect, test } from "bun:test";
import type { Playback, PlaybackAck } from "./playback";
import type { SttCallbacks, SttTurnLike, Transcript } from "./stt";
import { CascadeProvider } from "./cascade-provider";
import { REPEAT_REQUEST, Turn, type Clock, type TurnOptions } from "./turn";
import { EnergyVad, FRAME_SAMPLES } from "./vad";

/** One 20 ms frame whose RMS is about `rms`. */
const frame = (rms: number) => new Int16Array(FRAME_SAMPLES).fill(Math.round(rms * 32768));

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A clock the test advances; due timers run in order, so a scheduled call is a plain call. */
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

type SubmitCall = { text: string; heard?: string };

/** A conversation whose deltas the test pushes, so a reply can be held open mid-sentence. */
const makeConversation = (log: string[]) => {
  const submits: SubmitCall[] = [];
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let failure: Error | undefined;
  let finished = false;
  let aborts = 0;
  const conversation: TurnOptions["conversation"] = {
    submit: (text, options) => {
      submits.push({ text, ...(options?.heard === undefined ? {} : { heard: options.heard }) });
      log.push(`submit:${text}`);
      return (async function* () {
        while (true) {
          if (failure !== undefined) throw failure;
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
      log.push("abort");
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
  /** The model stream breaks at the next iteration, after the deltas already queued. */
  const fail = (error: Error) => {
    failure = error;
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };
  return {
    conversation,
    submits,
    push,
    end,
    fail,
    aborts: () => aborts,
  };
};

const makePlayback = (log: string[], heard: string) => {
  const calls = {
    begin: 0,
    announcements: [] as string[][],
    sentences: [] as string[],
    audio: [] as number[],
    finish: 0,
    stop: 0,
    acks: [] as PlaybackAck[],
  };
  const playback: Pick<Playback, "begin" | "announcement" | "sentence" | "audio" | "finish" | "stop" | "ack"> = {
    begin: async () => {
      calls.begin++;
      log.push("begin");
      return 1;
    },
    announcement: (ids) => {
      calls.announcements.push(ids);
      log.push("announcement");
    },
    sentence: async (text) => {
      calls.sentences.push(text);
      log.push(`sentence:${text}`);
    },
    audio: (pcm) => {
      calls.audio.push(pcm.byteLength);
      log.push("audio");
    },
    finish: () => {
      calls.finish++;
      log.push("finish");
    },
    stop: async () => {
      calls.stop++;
      log.push("stop");
      return heard;
    },
    ack: async (ack) => {
      calls.acks.push(ack);
      log.push("ack");
    },
  };
  return { playback, calls };
};

type FakeSttTurn = SttTurnLike & {
  frames: Int16Array[];
  closed: boolean;
  spokenMs?: number;
  /** The recognizer's interim transcript of this session. */
  interim(text: string): void;
};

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
      end: async (spokenMs) => {
        turn.spokenMs = spokenMs;
        return transcript();
      },
      close: () => {
        turn.closed = true;
      },
    };
    turns.push(turn);
    return turn;
  };
  return { factory, turns };
};

type RigOptions = {
  transcript?: () => Transcript;
  heard?: string;
  /** Replaces the one-chunk TTS, e.g. a request that stays pending until it is aborted. */
  tts?: (text: string, signal: AbortSignal) => AsyncIterable<Uint8Array>;
  /** The agent's own wait line (k-filler-1): the wait and the picker, as the loop wires them. */
  waitLine?: { ms: number; pick(): string | undefined };
};

const makeRig = (options: RigOptions = {}) => {
  const log: string[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const voiceEvents: string[] = [];
  const { clock, advance } = makeClock();
  const conversation = makeConversation(log);
  const playback = makePlayback(log, options.heard ?? "");
  const stt = makeStt(options.transcript ?? (() => ({ text: "start the build" })));
  const ttsSignals: AbortSignal[] = [];
  const vad = new EnergyVad();
  const turn = new Turn({
    vad,
    provider: new CascadeProvider({
      stt: stt.factory,
      tts:
        options.tts ??
        async function* (text, signal) {
          log.push(`tts:${text}`);
          ttsSignals.push(signal);
          yield new Uint8Array(320);
        },
      now: clock.now,
    }),
    conversation: conversation.conversation,
    playback: playback.playback,
    onStage: (stage, fields) => stages.push({ stage, fields }),
    onVoiceEvent: (event) => voiceEvents.push(event.event),
    ...(options.waitLine === undefined ? {} : { waitLine: options.waitLine }),
    clock,
  });
  /** Push `count` frames, 20 ms apart, and run the timers they pass. */
  const push = (rms: number, count: number) => {
    for (let i = 0; i < count; i++) {
      turn.onFrame(frame(rms));
      advance(20);
    }
  };
  /** The open turn's first words, as the recognizer's interim: a barge-in cuts at them (d-noise-1). */
  const words = (text = "no") => stt.turns.at(-1)?.interim(text);
  return {
    turn,
    log,
    stages,
    voiceEvents,
    advance,
    push,
    words,
    vad,
    conversation,
    playback: playback.calls,
    stt,
    ttsSignals,
  };
};

const SPEECH = 0.05;
const SILENCE = 0.0005;

/** Speak one whole turn: loud frames, then enough silence for the VAD's 700 ms end of turn. */
const speak = (rig: ReturnType<typeof makeRig>) => {
  rig.push(SPEECH, 12);
  rig.push(SILENCE, 40);
};

test("a normal turn: STT final, submit, one sentence at a time, finish at the end", async () => {
  const rig = makeRig();
  speak(rig);
  await tick();

  expect(rig.conversation.submits).toEqual([{ text: "start the build" }]);
  expect(rig.stt.turns).toHaveLength(1);
  // The session got the frames of the turn, from the confirmed speech start on.
  expect(rig.stt.turns[0].frames.length).toBeGreaterThan(0);
  expect(rig.stt.turns[0].spokenMs).toBeGreaterThan(600);

  // First sentence reaches TTS while the rest of the reply is still arriving.
  rig.conversation.push("Starting it now.");
  await tick();
  expect(rig.playback.sentences).toEqual(["Starting it now."]);
  expect(rig.log).toContain("tts:Starting it now.");
  expect(rig.log).toContain("audio");
  expect(rig.playback.finish).toBe(0);

  rig.conversation.push(" I will tell you when.");
  rig.conversation.end();
  await tick();
  expect(rig.playback.sentences).toEqual(["Starting it now.", "I will tell you when."]);
  expect(rig.playback.finish).toBe(1);

  const order = rig.log.filter((line) => !line.startsWith("tts:"));
  expect(order).toEqual([
    `submit:start the build`,
    "begin",
    "sentence:Starting it now.",
    "audio",
    "sentence:I will tell you when.",
    "audio",
    "finish",
  ]);
});

test("barge-in stops playback, aborts TTS and the reply, and the heard text rides the next submit", async () => {
  const rig = makeRig({ heard: "Starting it now.", transcript: () => ({ text: "no, the other project" }) });
  rig.push(SPEECH, 12);
  rig.push(SILENCE, 40);
  await tick();
  rig.conversation.push("Starting it now. I will tell you when.");
  await tick();
  // The reply plays but never ends: the second sentence waits for a delta that does not come.
  expect(rig.playback.finish).toBe(0);
  const replies = rig.playback.sentences.length;

  // The guard of section 6 is 400 ms from the first sound.
  rig.advance(500);
  rig.push(SPEECH, 7);
  rig.words();
  await tick();

  expect(rig.playback.stop).toBe(1);
  expect(rig.conversation.aborts()).toBe(1);
  expect(rig.ttsSignals[0].aborted).toBe(true);
  expect(rig.playback.finish).toBe(0);
  expect(rig.playback.sentences).toHaveLength(replies);

  const bargeIn = rig.stages.find((entry) => entry.stage === "barge_in");
  expect(bargeIn?.fields?.rms).toBeGreaterThan(0.04);
  expect(bargeIn?.fields?.ms_since_reply_start).toBeGreaterThan(0);

  // The new turn's submit carries the heard text of the cut reply.
  rig.push(SILENCE, 40);
  await tick();
  expect(rig.conversation.submits[1]).toEqual({ text: "no, the other project", heard: "Starting it now." });
});

test("after the TTS stream ends a barge-in still stops the page and keeps the heard text", async () => {
  const rig = makeRig({ heard: "Starting it now.", transcript: () => ({ text: "no, the other project" }) });
  speak(rig);
  await tick();
  rig.conversation.push("Starting it now.");
  rig.conversation.end();
  await tick();
  // The last byte was sent and finish() ran, but no ack says the page played it yet.
  expect(rig.playback.finish).toBe(1);

  rig.advance(500);
  rig.push(SPEECH, 7);
  rig.words();
  await tick();
  expect(rig.playback.stop).toBe(1);
  expect(rig.conversation.aborts()).toBe(1);
  const bargeIn = rig.stages.find((entry) => entry.stage === "barge_in");
  expect(bargeIn?.fields?.rms).toBeGreaterThan(0.04);

  rig.push(SILENCE, 40);
  await tick();
  expect(rig.conversation.submits[1]).toEqual({ text: "no, the other project", heard: "Starting it now." });
});

test("a whole-utterance ack ends the playing state and the VAD returns to its normal thresholds", async () => {
  const rig = makeRig();
  speak(rig);
  await tick();
  rig.conversation.push("Starting it now.");
  rig.conversation.end();
  await tick();
  expect(rig.playback.finish).toBe(1);

  // 0.008 sits between the normal (0.004) and playing (0.012) start thresholds (d-vad-1).
  rig.advance(500);
  rig.push(0.008, 6);
  await tick();
  expect(rig.playback.stop).toBe(0);

  // The single audio chunk was 320 bytes, 10 ms.
  await rig.turn.onPlaybackAck({ generation: 1, utteranceId: 1, playedMs: 10 });
  expect(rig.playback.acks).toHaveLength(1);

  rig.advance(500);
  rig.push(0.008, 10);
  await tick();
  // Nothing plays any more, so the same level is a speech start now.
  expect(rig.stt.turns).toHaveLength(2);
  expect(rig.playback.stop).toBe(0);
});

test("an abort with a TTS request still pending leaves no unhandled rejection", async () => {
  const signals: AbortSignal[] = [];
  const pendingTts = async function* (_text: string, signal: AbortSignal) {
    signals.push(signal);
    await new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => {
        const error = new Error("The operation was aborted.");
        error.name = "AbortError";
        reject(error);
      });
    });
  };
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const rig = makeRig({ tts: pendingTts });
    speak(rig);
    await tick();
    // One complete sentence reaches TTS, and its fetch-like call never answers.
    rig.conversation.push("Starting it now.");
    await tick();
    expect(signals).toHaveLength(1);

    rig.advance(500);
    rig.push(SPEECH, 12);
    rig.words();
    await tick();
    expect(signals[0].aborted).toBe(true);

    rig.conversation.end();
    await tick();
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a failed TTS sentence stops the chain: no later sentence is spoken and finish() is not called", async () => {
  const ttsCalls: string[] = [];
  const rig = makeRig({
    tts: async function* (text) {
      ttsCalls.push(text);
      if (text === "Two.") throw new Error("tts 500");
      yield new Uint8Array(320);
    },
  });
  speak(rig);
  await tick();
  rig.conversation.push("One. Two. Three.");
  rig.conversation.end();
  await tick();

  // The sentence that failed stays the last one: "Three." is neither recorded nor synthesized, so
  // one sentence is never skipped over in favour of the next, and no gap hides the text after it.
  expect(rig.playback.sentences).toEqual(["One.", "Two."]);
  expect(ttsCalls).toEqual(["One.", "Two."]);
  expect(rig.playback.finish).toBe(0);
  expect(rig.stages.filter((entry) => entry.stage === "reply_failed")).toHaveLength(1);
});

test("a barge-in during the first TTS fetch leaves the two later sentences untouched", async () => {
  const signals: AbortSignal[] = [];
  const ttsCalls: string[] = [];
  const pendingTts = async function* (text: string, signal: AbortSignal) {
    ttsCalls.push(text);
    signals.push(signal);
    await new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => {
        const error = new Error("The operation was aborted.");
        error.name = "AbortError";
        reject(error);
      });
    });
  };
  const rig = makeRig({ tts: pendingTts });
  speak(rig);
  await tick();
  // Three sentences are queued in the chain before the first one has any audio.
  rig.conversation.push("One. Two. Three.");
  await tick();
  expect(rig.playback.sentences).toEqual(["One."]);

  // Nothing plays yet, so this is an ordinary speech start; it is still a barge-in.
  rig.push(SPEECH, 12);
  rig.words();
  await tick();
  expect(rig.playback.stop).toBe(1);
  expect(rig.playback.sentences).toEqual(["One."]);
  expect(ttsCalls).toEqual(["One."]);
  expect(signals).toHaveLength(1);
});

test("a model failure mid-reply keeps the reply playing: a barge-in still stops the page", async () => {
  let turns = 0;
  const rig = makeRig({
    transcript: () => (++turns === 1 ? { text: "start the build" } : { empty: "dropped", spokenMs: 900 }),
  });
  speak(rig);
  await tick();
  rig.conversation.push("Starting it now.");
  await tick();
  expect(rig.playback.audio).toHaveLength(1);

  rig.conversation.fail(new Error("the reply stream broke"));
  await tick();
  // The queued sentence played, but nothing marked the reply whole or cleared it.
  expect(rig.playback.finish).toBe(0);
  expect(rig.stages.filter((entry) => entry.stage === "reply_failed")).toHaveLength(1);

  // The page still plays that audio, so voice activity is a barge-in.
  rig.advance(500);
  rig.push(SPEECH, 7);
  rig.words();
  await tick();
  expect(rig.playback.stop).toBe(1);
  expect(rig.conversation.aborts()).toBe(1);

  // The barge-in turn is dropped, so no fresh reply turns the playing mode back on: 0.008 starts one.
  rig.push(SILENCE, 40);
  await tick();
  expect(rig.conversation.submits).toHaveLength(1);
  rig.push(0.008, 10);
  await tick();
  expect(rig.stt.turns).toHaveLength(3);
});

test("a model failure mid-reply: an ack of the audio already sent ends the playing state", async () => {
  const rig = makeRig();
  speak(rig);
  await tick();
  rig.conversation.push("Starting it now.");
  await tick();
  rig.conversation.fail(new Error("the reply stream broke"));
  await tick();
  expect(rig.playback.finish).toBe(0);

  // Until the ack the reply still plays: a level under the playing start threshold starts nothing.
  rig.push(0.008, 6);
  await tick();
  expect(rig.stt.turns).toHaveLength(1);

  // The page played the one 10 ms chunk the reply managed to send.
  await rig.turn.onPlaybackAck({ generation: 1, utteranceId: 1, playedMs: 10 });
  expect(rig.playback.acks).toHaveLength(1);

  // Nothing plays any more, so the same level is a speech start now.
  rig.push(0.008, 10);
  await tick();
  expect(rig.stt.turns).toHaveLength(2);
  expect(rig.playback.stop).toBe(0);
});

test("a first audio chunk that arrives after the reply was cleared does not start the playing mode", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const rig = makeRig({
    tts: async function* () {
      await gate;
      yield new Uint8Array(320);
    },
  });
  let playingStarts = 0;
  const started = rig.vad.playbackStarted.bind(rig.vad);
  rig.vad.playbackStarted = (nowMs: number) => {
    playingStarts++;
    started(nowMs);
  };
  speak(rig);
  await tick();
  rig.conversation.push("Starting it now.");
  await tick();
  expect(rig.playback.sentences).toEqual(["Starting it now."]);

  // The barge-in stops the reply before the fetch's first chunk arrives.
  rig.push(SPEECH, 12);
  rig.words();
  await tick();
  expect(rig.playback.stop).toBe(1);

  release();
  await tick();
  expect(playingStarts).toBe(0);
  expect(rig.playback.audio).toHaveLength(0);
});

test("an empty heard text is never passed to the next submit", async () => {
  const rig = makeRig({ heard: "", transcript: () => ({ text: "hello" }) });
  rig.push(SPEECH, 12);
  rig.push(SILENCE, 40);
  await tick();
  rig.conversation.push("Working on it.");
  await tick();

  rig.advance(500);
  rig.push(SPEECH, 7);
  rig.words();
  await tick();
  expect(rig.playback.stop).toBe(1);

  rig.push(SILENCE, 40);
  await tick();
  expect(rig.conversation.submits[1]).toEqual({ text: "hello" });
  expect("heard" in rig.conversation.submits[1]).toBe(false);
});

test("an empty final under 2 s is dropped silently", async () => {
  const rig = makeRig({ transcript: () => ({ empty: "dropped", spokenMs: 900 }) });
  speak(rig);
  await tick();
  expect(rig.conversation.submits).toHaveLength(0);
  expect(rig.playback.begin).toBe(0);
});

test("an empty final at 3 s submits nothing: no repeat request and no model call", async () => {
  const rig = makeRig({ transcript: () => ({ empty: "dropped", spokenMs: 3000 }) });
  speak(rig);
  await tick();
  expect(rig.conversation.submits).toHaveLength(0);
  expect(rig.playback.begin).toBe(0);
});

test("a turn cut by a disconnect is never submitted; the next turn asks the owner to repeat", async () => {
  const rig = makeRig({ transcript: () => ({ text: "start the build" }) });
  rig.push(SPEECH, 10);
  await tick();
  expect(rig.stt.turns).toHaveLength(1);

  rig.turn.onDisconnect();
  expect(rig.stt.turns[0].closed).toBe(true);

  // The rest of the audio of the cut turn arrives and its VAD end of turn still fires: no submit.
  rig.push(SILENCE, 40);
  await tick();
  expect(rig.conversation.submits).toHaveLength(0);
  expect(rig.stt.turns[0].spokenMs).toBeUndefined();

  // The next turn submits its own words, and it starts by asking the owner to repeat.
  speak(rig);
  await tick();
  expect(rig.conversation.submits).toHaveLength(1);
  expect(rig.conversation.submits[0].text).toBe(`${REPEAT_REQUEST}\nstart the build`);
});

test("the barge-in guard counts from the first sound of the reply, not of each sentence", async () => {
  const rig = makeRig({ heard: "Starting it now." });
  speak(rig);
  await tick();
  rig.conversation.push("Starting it now.");
  await tick();
  expect(rig.playback.sentences).toEqual(["Starting it now."]);

  // The second sentence starts long after the reply's first sound: its own first chunk must not
  // restart the 400 ms guard, so a barge-in right after it still counts.
  rig.advance(500);
  rig.conversation.push(" I will tell you when.");
  await tick();
  expect(rig.playback.sentences).toEqual(["Starting it now.", "I will tell you when."]);

  rig.push(SPEECH, 7);
  rig.words();
  await tick();
  expect(rig.playback.stop).toBe(1);
  expect(rig.playback.finish).toBe(0);
});

test("a reply that starts before the wait speaks no wait line", async () => {
  const rig = makeRig({ waitLine: { ms: 1500, pick: () => "让我想想。" } });
  speak(rig);
  await tick();
  rig.conversation.push("Starting it now.");
  await tick();
  rig.advance(2000);
  await tick();
  rig.conversation.end();
  await tick();

  expect(rig.playback.sentences).toEqual(["Starting it now."]);
  expect(rig.stages.filter((entry) => entry.stage === "wait_line")).toHaveLength(0);
});

test("a reply that has not started by the wait speaks one of the agent's lines, then the reply, in order", async () => {
  const rig = makeRig({ waitLine: { ms: 1500, pick: () => "让我想想。" } });
  speak(rig);
  await tick();

  // The wait fires with no reply text: the agent's own line is spoken first, finished as a
  // sentence, and RESPONSE_STARTED has not fired — it stays on the model's first delta.
  rig.advance(1600);
  await tick();
  expect(rig.playback.sentences).toEqual(["让我想想。"]);
  expect(rig.stages).toContainEqual({ stage: "wait_line", fields: { ms: 1500 } });
  expect(rig.voiceEvents).not.toContain("RESPONSE_STARTED");

  // The reply's first sentence follows the wait line, never over it, and only one line was spoken.
  rig.conversation.push("It is the blue one.");
  await tick();
  expect(rig.voiceEvents).toContain("RESPONSE_STARTED");
  rig.conversation.end();
  await tick();
  expect(rig.playback.sentences).toEqual(["让我想想。", "It is the blue one."]);
  expect(rig.stages.filter((entry) => entry.stage === "wait_line")).toHaveLength(1);
  expect(rig.playback.finish).toBe(1);
});

test("no file or an empty file: nothing is spoken", async () => {
  const rig = makeRig({ waitLine: { ms: 1500, pick: () => undefined } });
  speak(rig);
  await tick();
  rig.advance(1600);
  await tick();

  expect(rig.playback.sentences).toEqual([]);
  expect(rig.stages.filter((entry) => entry.stage === "wait_line")).toHaveLength(0);

  // The reply itself is untouched: it speaks exactly as without the wait line.
  rig.conversation.push("Starting it now.");
  rig.conversation.end();
  await tick();
  expect(rig.playback.sentences).toEqual(["Starting it now."]);
  expect(rig.playback.finish).toBe(1);
});

test("waitLineMs 0 turns it off", async () => {
  const rig = makeRig({ waitLine: { ms: 0, pick: () => "让我想想。" } });
  speak(rig);
  await tick();
  rig.advance(3000);
  await tick();

  expect(rig.playback.sentences).toEqual([]);
  rig.conversation.push("Starting it now.");
  rig.conversation.end();
  await tick();
  expect(rig.playback.sentences).toEqual(["Starting it now."]);
});

test("a barge-in during the wait line stops it and the reply", async () => {
  const signals: AbortSignal[] = [];
  const pendingTts = async function* (_text: string, signal: AbortSignal) {
    signals.push(signal);
    await new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => {
        const error = new Error("The operation was aborted.");
        error.name = "AbortError";
        reject(error);
      });
    });
  };
  const rig = makeRig({ waitLine: { ms: 1500, pick: () => "让我想想。" }, tts: pendingTts });
  speak(rig);
  await tick();

  // The wait line reaches a TTS request that never answers, so the wait line is still speaking.
  rig.advance(1600);
  await tick();
  expect(rig.playback.sentences).toEqual(["让我想想。"]);
  expect(signals).toHaveLength(1);

  rig.advance(500);
  rig.push(SPEECH, 12);
  rig.words();
  await tick();
  expect(rig.playback.stop).toBe(1);
  expect(rig.conversation.aborts()).toBe(1);
  expect(signals[0].aborted).toBe(true);

  // The reply, arriving after the barge-in, speaks nothing more and never finishes.
  rig.conversation.push("It is the blue one.");
  rig.conversation.end();
  await tick();
  expect(rig.playback.sentences).toEqual(["让我想想。"]);
  expect(rig.playback.finish).toBe(0);
});

test("a barge-in before the wait fires speaks no wait line", async () => {
  const rig = makeRig({ waitLine: { ms: 1500, pick: () => "让我想想。" } });
  speak(rig);
  await tick();

  // The turn is cut before the wait fires; the timer then fires into an aborted reply.
  rig.advance(500);
  rig.push(SPEECH, 12);
  rig.words();
  await tick();
  rig.advance(2000);
  await tick();

  expect(rig.playback.sentences).toEqual([]);
  expect(rig.stages.filter((entry) => entry.stage === "wait_line")).toHaveLength(0);
  expect(rig.log.filter((line) => line.startsWith("tts:"))).toEqual([]);
});
