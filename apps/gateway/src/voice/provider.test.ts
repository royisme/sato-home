// The provider seam (s-voice-seam): a fake VoiceProvider drives one full turn — the final of a
// spoken utterance, the reply's deltas, speak, and a barge-in that interrupts it — so Turn depends
// on the seam alone, with no STT or TTS module anywhere near it.

import { expect, test } from "bun:test";
import type { Playback } from "./playback";
import type { VoiceProvider, VoiceProviderEvents, VoiceProviderEventName } from "./provider";
import { Turn, type Clock, type TurnOptions } from "./turn";
import { EnergyVad, FRAME_SAMPLES } from "./vad";

/** One 20 ms frame whose RMS is about `rms`, as turn.test.ts builds its frames. */
const frame = (rms: number) => new Int16Array(FRAME_SAMPLES).fill(Math.round(rms * 32768));

const SPEECH = 0.05;
const SILENCE = 0.0005;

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

/**
 * A provider the test scripts by hand: it reports a fixed final when the host ends the turn, and
 * `speak` reads the reply's deltas, reporting one sentence and one audio chunk per finished
 * sentence. `stop` marks the speak interrupted; the reply's stream ends when the test ends it.
 */
class FakeProvider implements VoiceProvider {
  readonly endpointing = "host";
  readonly streamsText = true;
  private readonly handlers: Partial<{ [K in VoiceProviderEventName]: VoiceProviderEvents[K] }> = {};
  /** The words a turn's activityEnd finalizes with, oldest turn first. */
  private readonly finals: string[] = [];
  /** Grows by 1 per speak; `stop` marks the newest one, as the cascade's epoch does. */
  private speakCount = 0;
  private stoppedSpeak = -1;
  /** How many times the host started and ended listening, and cut the spoken reply. */
  started = 0;
  stoppedCount = 0;
  /** Each speak's outcome promise, oldest first. */
  readonly speaks: Promise<"played" | "interrupted">[] = [];

  constructor(private readonly finalTexts: string[]) {
    this.finals.push(...finalTexts);
  }

  on<K extends VoiceProviderEventName>(event: K, handler: VoiceProviderEvents[K]): void {
    this.handlers[event] = handler;
  }

  audio(): void {}

  activityStart(): void {
    this.started++;
  }

  activityEnd(): void {
    const text = this.finals.shift() ?? "";
    this.handlers.final?.({ text, speechStartMs: 0 });
  }

  async speak(deltas: AsyncIterable<string>, signal: AbortSignal): Promise<"played" | "interrupted"> {
    const mine = ++this.speakCount;
    const outcome = (async () => {
      let pending = "";
      for await (const delta of deltas) {
        pending += delta;
        const sentence = pending.trim();
        if (sentence.endsWith(".")) {
          pending = "";
          await this.handlers.spokenText?.(sentence);
          if (signal.aborted || this.stoppedSpeak === mine) break;
          this.handlers.audio?.(new Uint8Array(320));
        }
      }
      return this.stoppedSpeak === mine ? "interrupted" : "played";
    })();
    this.speaks.push(outcome);
    return outcome;
  }

  stop(): void {
    this.stoppedSpeak = this.speakCount;
    this.stoppedCount++;
  }

  close(): void {}
}

/** A conversation whose first reply the test holds open; later replies end empty at once. */
const makeConversation = () => {
  const submits: { text: string; heard?: string }[] = [];
  let wake: (() => void) | undefined;
  let aborts = 0;
  const conversation: TurnOptions["conversation"] = {
    submit: (text, options) => {
      submits.push({ text, ...(options?.heard === undefined ? {} : { heard: options.heard }) });
      return (async function* () {
        if (submits.length === 1) {
          yield "It is noon.";
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      })();
    },
    abort: async () => {
      aborts++;
    },
    // As the real `interrupt` with no tool call in flight (agent/conversation.ts): it aborts.
    interrupt: async () => {
      aborts++;
      return "stopped";
    },
  };
  return {
    conversation,
    submits,
    aborts: () => aborts,
    endFirstReply: () => {
      const resolve = wake;
      wake = undefined;
      resolve?.();
    },
  };
};

test("a fake provider drives a full turn: final, reply deltas, speak, interrupted by barge-in", async () => {
  const conversation = makeConversation();
  const playbackCalls = { sentences: [] as string[], audio: 0, stop: 0 };
  const playback: Pick<Playback, "begin" | "announcement" | "sentence" | "audio" | "finish" | "stop" | "ack"> = {
    begin: async () => 1,
    announcement: () => {},
    sentence: async (text) => {
      playbackCalls.sentences.push(text);
    },
    audio: () => {
      playbackCalls.audio++;
    },
    finish: () => {},
    stop: async () => {
      playbackCalls.stop++;
      return "It is noon.";
    },
    ack: async () => {},
  };
  const { clock, advance } = makeClock();
  const provider = new FakeProvider(["what time is it", "no, wait"]);
  const turn = new Turn({
    vad: new EnergyVad(),
    provider,
    conversation: conversation.conversation,
    playback,
    clock,
  });
  /** Push `count` frames of one level, 20 ms apart, and run the timers they pass. */
  const push = (rms: number, count: number) => {
    for (let i = 0; i < count; i++) {
      turn.onFrame(frame(rms));
      advance(20);
    }
  };

  // The owner speaks; the host's VAD ends the turn; the provider's final arrives before the submit.
  push(SPEECH, 12);
  push(SILENCE, 40);
  await tick();
  expect(provider.started).toBe(1);
  expect(conversation.submits).toEqual([{ text: "what time is it" }]);

  // The reply's first sentence is spoken through the provider's events: recorded, then its audio.
  await tick();
  expect(playbackCalls.sentences).toEqual(["It is noon."]);
  expect(playbackCalls.audio).toBe(1);

  // The reply keeps playing (its stream stays open), and the owner barges in: a sound alone cuts
  // nothing until it has words (d-noise-1).
  advance(500);
  push(SPEECH, 7);
  await tick();
  expect(playbackCalls.stop).toBe(0);

  // The barge-in turn finalizes through the seam: its words cut the reply, and its submit carries
  // the heard text.
  push(SILENCE, 40);
  await tick();
  expect(playbackCalls.stop).toBe(1);
  expect(conversation.aborts()).toBe(1);
  expect(provider.stoppedCount).toBe(1);
  expect(provider.started).toBe(2);
  expect(conversation.submits[1]).toEqual({ text: "no, wait", heard: "It is noon." });

  // The interrupted speak resolves "interrupted" once its stream ends; the second played out empty.
  conversation.endFirstReply();
  expect(await provider.speaks[0]).toBe("interrupted");
  expect(await provider.speaks[1]).toBe("played");
});
