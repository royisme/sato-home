// Seam tests for voice utterance audio handover (k-geminidecision-1): verifies createAudioHandover single-slot matching and stale clearing, HomeSTT batch and streaming audio capture, and HomeLLM forwarding to intake.owner without network or models.

import { beforeAll, describe, expect, it } from "bun:test";
import { initializeLogger, llm, stt, VAD, VADEventType, type VADEvent, type VADStream } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import type { OwnerOptions } from "../../coordinator/intake";
import { createAudioHandover, HomeLLM } from "./home-llm";
import { HomeSTT } from "./speech-plugins";

beforeAll(() => {
  initializeLogger({ pretty: false, level: "silent" });
});

class ScriptedVad extends VAD {
  label = "scripted-vad";
  constructor(private readonly events: VADEvent[]) {
    super({ updateInterval: 20 });
  }
  override stream(): VADStream {
    const events = this.events;
    // boundary: minimal test fake of LiveKit VADStream yielding scripted VAD events.
    return {
      pushFrame() {},
      flush() {},
      endInput() {},
      close() {},
      async *[Symbol.asyncIterator]() {
        for (const ev of events) yield ev;
      },
    } as unknown as VADStream;
  }
}

describe("createAudioHandover", () => {
  it("returns PCM once on matching text and returns undefined on a second take", () => {
    const handover = createAudioHandover();
    const pcm = new Int16Array([10, -20, 300, -400]);
    handover.save("turn on the lamp", pcm);
    pcm[0] = 9999;

    const first = handover.take("turn on the lamp");
    expect(first).toEqual(new Int16Array([10, -20, 300, -400]));
    expect(handover.take("turn on the lamp")).toBeUndefined();
  });

  it("matches whitespace-trimmed text", () => {
    const handover = createAudioHandover();
    const pcm = new Int16Array([1, 2, 3]);
    handover.save("  check the weather  \n", pcm);

    expect(handover.take("check the weather")).toEqual(pcm);
  });

  it("returns undefined on mismatched text and clears stale PCM so a later matching call never gets it", () => {
    const handover = createAudioHandover();
    handover.save("first utterance", new Int16Array([7, 8, 9]));

    expect(handover.take("unrelated utterance")).toBeUndefined();
    expect(handover.take("first utterance")).toBeUndefined();
  });

  it("concatenates PCM across multiple finals joined with spaces for a paused turn, and matches trailing suffixes", () => {
    const handover = createAudioHandover();
    handover.save("明天天气", new Int16Array([1, 2]));
    handover.save("怎么样", new Int16Array([3, 4, 5]));
    expect(handover.take("明天天气 怎么样")).toEqual(new Int16Array([1, 2, 3, 4, 5]));
    expect(handover.take("明天天气 怎么样")).toBeUndefined();

    // Unconsumed earlier noise followed by the real utterance matches only the trailing suffix.
    handover.save("noise", new Int16Array([9, 9]));
    handover.save("open the door", new Int16Array([10, 20]));
    expect(handover.take("open the door")).toEqual(new Int16Array([10, 20]));
  });
});

describe("HomeLLM audio handover", () => {
  it("forwards matched PCM via OwnerOptions.audio and omits audio when unmatched", async () => {
    const captured: Array<{ text: string; options: OwnerOptions | undefined }> = [];
    const handover = createAudioHandover();

    const homeLlm = new HomeLLM({
      takeUtteranceAudio: handover.take,
      intake: {
        async *owner(_conv, text, options) {
          captured.push({ text, options });
          yield "ok";
        },
        cut: () => {},
      },
    });

    const pcm = new Int16Array([11, 22, 33, 44]);
    handover.save("set a timer", pcm);

    const matchedCtx = llm.ChatContext.empty();
    matchedCtx.addMessage({ role: "user", content: "  set a timer " });
    for await (const _chunk of homeLlm.chat({ chatCtx: matchedCtx })) {
      // Drain stream.
    }

    const unmatchedCtx = llm.ChatContext.empty();
    unmatchedCtx.addMessage({ role: "user", content: "what time is it" });
    for await (const _chunk of homeLlm.chat({ chatCtx: unmatchedCtx })) {
      // Drain stream.
    }

    expect(captured).toHaveLength(2);
    expect(captured[0]!.text).toBe("  set a timer ");
    expect(captured[0]!.options?.audio).toEqual(pcm);
    expect(captured[1]!.text).toBe("what time is it");
    expect("audio" in (captured[1]!.options ?? {})).toBe(false);
  });

  it("captures 16 kHz mono PCM from both HomeSTT batch and streaming paths into the handover", async () => {
    const handover = createAudioHandover();

    // Batch _recognize path (used by stt.StreamAdapter).
    const batchStt = new HomeSTT({
      speech: { transcribe: async () => ({ text: "batch words" }) },
      onUtteranceAudio: handover.save,
    });
    const batchPcm = new Int16Array(320).fill(55);
    await batchStt.recognize(new AudioFrame(batchPcm, 16000, 1, 320));
    expect(handover.take("batch words")).toEqual(batchPcm);

    // Streaming VAD END_OF_SPEECH path.
    const streamPcm = new Int16Array(640).fill(77);
    const full = new AudioFrame(streamPcm, 16000, 1, 640);
    const vad = new ScriptedVad([
      {
        type: VADEventType.START_OF_SPEECH,
        samplesIndex: 0, timestamp: 0, speechDuration: 20, silenceDuration: 0,
        frames: [], probability: 0.9, inferenceDuration: 1, speaking: true,
        rawAccumulatedSilence: 0, rawAccumulatedSpeech: 20,
      },
      {
        type: VADEventType.END_OF_SPEECH,
        samplesIndex: 640, timestamp: 40, speechDuration: 0, silenceDuration: 20,
        frames: [full], probability: 0.1, inferenceDuration: 1, speaking: false,
        rawAccumulatedSilence: 20, rawAccumulatedSpeech: 0,
      },
    ]);
    let seenBeforeFinal = false;
    const streamingStt = new HomeSTT({
      speech: {
        transcribe: async () => ({ text: "unused" }),
        stt: () => ({
          send: () => {},
          end: async () => ({ text: "live words" }),
          close: () => {},
        }),
      },
      vad,
      onUtteranceAudio: (text, pcm) => {
        handover.save(text, pcm);
      },
    });
    const stream = streamingStt.stream();
    stream.endInput();
    for await (const ev of stream) {
      if (ev.type === stt.SpeechEventType.FINAL_TRANSCRIPT) {
        const taken = handover.take(ev.alternatives?.[0]?.text ?? "");
        seenBeforeFinal = taken !== undefined && taken.length === 640 && taken[0] === 77;
      }
    }
    expect(seenBeforeFinal).toBe(true);
  });
});
