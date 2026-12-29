// Seam tests for dual-mind voice tone propagation in intake (k-geminidecision-1): verifies audio forwarding to judge, structured tone on mouth TurnInput across attempts, unchanged owner text with separate tone argument to think (including when the mouth marks its reply for the brain), absence of tone when omitted, and abort safety.

import { describe, expect, test } from "bun:test";
import { openDb } from "../db/open";
import type { TurnInput } from "../controller/turn";
import type { VoiceTone } from "../types";
import { createIntake } from "./intake";
import { createJournal } from "./journal";

const drain = async (stream: AsyncIterable<string>): Promise<string> => {
  let said = "";
  for await (const delta of stream) said += delta;
  return said;
};

describe("intake dual-mind voice tone", () => {
  test("passes options.audio to judge, carries tone on every mouth attempt, and gives think unchanged owner text plus tone as its own argument", async () => {
    const db = await openDb(":memory:");
    try {
      const journal = createJournal(db.database);
      const audio = new Int16Array([100, -200, 300]);
      const tone: VoiceTone = { label: "frustrated", confidence: 0.88 };
      const seenAudio: Array<Int16Array | undefined> = [];
      const mouthInputs: TurnInput[] = [];
      const thinks: Array<{ conv: string; seq: number; text: string; tone?: VoiceTone }> = [];
      let failedOnce = false;

      const intake = createIntake({
        journal,
        judge: (_conv, _seq, _text, _signal, givenAudio) => {
          seenAudio.push(givenAudio);
          return { hears: true, decision: Promise.resolve({ silent: false, woken: true, tone }) };
        },
        talk: async function* (input) {
          mouthInputs.push(input);
          if (!failedOnce) {
            failedOnce = true;
            throw new Error("transient first attempt failure");
          }
          yield "sure";
        },
        think: async (conv, seq, text, givenTone) => {
          thinks.push({ conv, seq, text, ...(givenTone === undefined ? {} : { tone: givenTone }) });
        },
      });

      const reply = await drain(intake.owner("device", "turn down the lights", { audio }));
      expect(reply).toBe("sure");
      expect(seenAudio).toEqual([audio]);
      expect(mouthInputs).toHaveLength(2);
      expect(mouthInputs[0]!.tone).toEqual(tone);
      expect(mouthInputs[1]!.tone).toEqual(tone);
      expect(thinks).toEqual([{ conv: "device", seq: 1, text: "turn down the lights", tone }]);
    } finally {
      await db.close();
    }
  });

  test("shares the judge tone with think as its own argument when judge returns woken: false and the mouth marks [BRAIN]", async () => {
    const db = await openDb(":memory:");
    try {
      const journal = createJournal(db.database);
      const tone: VoiceTone = { label: "anxious", confidence: 0.64 };
      const mouthInputs: TurnInput[] = [];
      const thinks: Array<{ conv: string; seq: number; text: string; tone?: VoiceTone }> = [];

      const intake = createIntake({
        journal,
        judge: () => ({ hears: true, decision: Promise.resolve({ silent: false, woken: false, tone }) }),
        talk: async function* (input) {
          mouthInputs.push(input);
          if (input.text === "actually book it") input.mouth?.onRoute("brain");
          yield "on it";
        },
        think: async (conv, seq, text, givenTone) => {
          thinks.push({ conv, seq, text, ...(givenTone === undefined ? {} : { tone: givenTone }) });
        },
      });

      // Without the mark: mouth gets tone, brain stays asleep.
      await drain(intake.owner("device", "just chatting"));
      expect(mouthInputs[0]!.tone).toEqual(tone);
      expect(thinks).toEqual([]);

      // With the mark: mouth gets tone and think gets unchanged owner words plus tone as its own argument.
      await drain(intake.owner("device", "actually book it"));
      expect(mouthInputs[1]!.tone).toEqual(tone);
      expect(thinks).toEqual([{ conv: "device", seq: 2, text: "actually book it", tone }]);
    } finally {
      await db.close();
    }
  });

  test("when the judge returns no tone, neither mouth TurnInput nor think receives one", async () => {
    const db = await openDb(":memory:");
    try {
      const journal = createJournal(db.database);
      const mouthInputs: TurnInput[] = [];
      const thinks: Array<{ conv: string; seq: number; text: string; tone?: VoiceTone }> = [];
      let woken = true;

      const intake = createIntake({
        journal,
        judge: () => ({ hears: true, decision: Promise.resolve({ silent: false, woken }) }),
        talk: async function* (input) {
          mouthInputs.push(input);
          yield "ok";
        },
        think: async (conv, seq, text, givenTone) => {
          thinks.push({ conv, seq, text, ...(givenTone === undefined ? {} : { tone: givenTone }) });
        },
      });

      await drain(intake.owner("device", "wake brain"));
      woken = false;
      await drain(intake.owner("device", "mouth only"));

      expect(mouthInputs).toHaveLength(2);
      expect("tone" in mouthInputs[0]!).toBe(false);
      expect("tone" in mouthInputs[1]!).toBe(false);
      expect(thinks).toEqual([{ conv: "device", seq: 1, text: "wake brain" }]);
    } finally {
      await db.close();
    }
  });

  test("an aborted turn during the wait for a judge that hears starts no mouth and neither injects tone nor wakes brain", async () => {
    const db = await openDb(":memory:");
    try {
      const journal = createJournal(db.database);
      let releaseJudge!: () => void;
      const judgeEntered = new Promise<void>((resolve) => {
        releaseJudge = resolve;
      });
      let resolveDecision!: () => void;
      const decisionGate = new Promise<void>((resolve) => {
        resolveDecision = resolve;
      });
      let talkCalled = false;
      const thinks: string[] = [];

      const intake = createIntake({
        journal,
        judge: () => {
          releaseJudge();
          return { hears: true, decision: decisionGate.then(() => ({ silent: false, woken: true, tone: { label: "happy", confidence: 0.9 } })) };
        },
        talk: async function* () {
          talkCalled = true;
          yield "unexpected";
        },
        think: async (_conv, _seq, text) => {
          thinks.push(text);
        },
      });

      const turn = drain(intake.owner("device", "interrupted words"));
      await judgeEntered;
      await intake.abort("device");
      resolveDecision();

      expect(await turn).toBe("");
      expect(talkCalled).toBe(false);
      expect(thinks).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
