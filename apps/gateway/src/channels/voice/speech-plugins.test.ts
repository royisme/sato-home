// Seam tests for HomeSTT and HomeTTS (batch and streaming): verifies 16 kHz resampling, VAD-driven live streaming STT with interims and fallback, speakable delta TTS streaming, AudioFrame reconstruction and first-chunk deadline without network.

import { beforeAll, describe, expect, it } from "bun:test";
import { initializeLogger, stt, tokenize, tts, VAD, VADEventType, type VADEvent, type VADStream } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import type { SttCallbacks } from "../../voice/stt";
import { HomeSTT, HomeTTS } from "./speech-plugins";

beforeAll(() => {
  initializeLogger({ pretty: false, level: "silent" });
});

describe("HomeSTT", () => {
  it("merges 16 kHz mono frames, records sttSeconds, and returns transcript text", async () => {
    const received: Int16Array[] = [];
    const sttPlugin = new HomeSTT({
      speech: {
        transcribe: async (pcm) => {
          received.push(pcm);
          return { text: "turn off the fan" };
        },
      },
    });

    const f1 = new AudioFrame(new Int16Array(1600).fill(100), 16000, 1, 1600);
    const f2 = new AudioFrame(new Int16Array(1600).fill(200), 16000, 1, 1600);
    const event = await sttPlugin.recognize([f1, f2]);

    expect(received).toHaveLength(1);
    expect(received[0]!.length).toBe(3200);
    expect(received[0]![0]).toBe(100);
    expect(received[0]![1600]).toBe(200);
    expect(event.alternatives?.[0]?.text).toBe("turn off the fan");
  });

  it("maps empty dropped transcripts to an empty string", async () => {
    const sttPlugin = new HomeSTT({
      speech: {
        transcribe: async () => ({ empty: "dropped", spokenMs: 250 }),
      },
    });

    const frame = new AudioFrame(new Int16Array(800), 16000, 1, 800);
    const event = await sttPlugin.recognize(frame);

    expect(event.alternatives?.[0]?.text).toBe("");
  });

  it("resamples non-16 kHz audio to 16 kHz mono before transcribing", async () => {
    const lengths: number[] = [];
    const sttPlugin = new HomeSTT({
      speech: {
        transcribe: async (pcm) => {
          lengths.push(pcm.length);
          return { text: "resampled" };
        },
      },
    });

    // 100 ms at 48 kHz mono -> ~1600 samples at 16 kHz mono.
    const frame48k = new AudioFrame(new Int16Array(4800), 48000, 1, 4800);
    const event = await sttPlugin.recognize(frame48k);

    expect(event.alternatives?.[0]?.text).toBe("resampled");
    expect(lengths[0]).toBe(1600);
  });
});

describe("HomeTTS", () => {
  it("speaks speakable(text), yields 16 kHz mono frames across arbitrary chunks", async () => {
    const spokenTexts: string[] = [];

    const samples = new Int16Array([10, -20, 300, -400]);
    const rawBytes = new Uint8Array(samples.buffer);

    const homeTts = new HomeTTS({
      speech: {
        async *tts(text) {
          spokenTexts.push(text);
          // Split across an odd byte boundary (3 + 5 = 8 bytes).
          yield rawBytes.subarray(0, 3);
          yield rawBytes.subarray(3);
        },
      },
    });

    const combined = await homeTts.synthesize("**Hello** [world](https://example.com)").collect();
    const expectedSpoken = "Hello world";

    expect(spokenTexts).toEqual([expectedSpoken]);
    expect(combined.sampleRate).toBe(16000);
    expect(combined.channels).toBe(1);
    expect(Array.from(combined.data)).toEqual([10, -20, 300, -400]);
  });

  it("works through tts.StreamAdapter with basic SentenceTokenizer", async () => {
    const calls: string[] = [];
    const frameBytes = new Uint8Array(new Int16Array([42, -42]).buffer);

    const homeTts = new HomeTTS({
      speech: {
        async *tts(text) {
          calls.push(text);
          yield frameBytes;
        },
      },
    });

    const adapter = new tts.StreamAdapter(homeTts, new tokenize.basic.SentenceTokenizer({ retainFormat: true }));
    const stream = adapter.stream();
    stream.pushText("This is the first longer sentence. And this is the second sentence.");
    stream.endInput();

    let totalSamples = 0;
    for await (const chunk of stream) {
      if (chunk === tts.SynthesizeStream.END_OF_STREAM) break;
      expect(chunk.frame.sampleRate).toBe(16000);
      expect(chunk.frame.channels).toBe(1);
      totalSamples += chunk.frame.samplesPerChannel;
    }

    expect(calls).toEqual(["This is the first longer sentence.", "And this is the second sentence."]);
    expect(totalSamples).toBe(4);
  });

  it("passes FIRST_CHUNK_MS as the third argument of speech.tts (d-voiceflush-1)", async () => {
    const calls: [string, number | undefined][] = [];
    const homeTts = new HomeTTS({
      speech: {
        async *tts(text, _signal, firstChunkMs) {
          calls.push([text, firstChunkMs]);
          yield new Uint8Array(new Int16Array([1, -1]).buffer);
        },
      },
    });

    await homeTts.synthesize("Hello.").collect();

    expect(calls).toEqual([["Hello.", 4000]]);
  });

  it("streams cleaned text directly to speech.ttsStream when provided, keeping v4 audio tags intact", async () => {
    const streamedTexts: string[] = [];
    const frameBytes = new Uint8Array(new Int16Array([7, -7, 8, -8]).buffer);

    const homeTts = new HomeTTS({
      speech: {
        async *tts() {},
        async *ttsStream(texts, _signal, firstChunkMs) {
          expect(firstChunkMs).toBe(4000);
          for await (const chunk of texts) streamedTexts.push(chunk);
          // Split across odd byte boundary (3 + 5 = 8 bytes).
          yield frameBytes.subarray(0, 3);
          yield frameBytes.subarray(3);
        },
      },
    });

    expect(homeTts.capabilities.streaming).toBe(true);
    const stream = homeTts.stream();
    stream.pushText("[whispers] **Hello** ");
    stream.pushText("[link](https://example.com)!");
    stream.endInput();

    const samples: number[] = [];
    for await (const chunk of stream) {
      if (chunk === tts.SynthesizeStream.END_OF_STREAM) break;
      samples.push(...Array.from(chunk.frame.data));
    }

    expect(streamedTexts).toEqual(["[whispers] Hello link! "]);
    expect(samples).toEqual([7, -7, 8, -8]);
  });

  it("holds unclosed square-bracket v4 tags across deltas even with punctuation or past 80 chars", async () => {
    const streamedTexts: string[] = [];
    const homeTts = new HomeTTS({
      speech: {
        async *tts() {},
        async *ttsStream(texts) {
          for await (const chunk of texts) streamedTexts.push(chunk);
          yield new Uint8Array(new Int16Array([1, 2]).buffer);
        },
      },
    });

    const stream = homeTts.stream();
    stream.pushText("[Low, steady voice! quiet description ");
    stream.pushText("continuing well past eighty characters before closing ");
    stream.pushText("here] Keep the lantern.");
    stream.endInput();

    const chunks: number[][] = [];
    for await (const item of stream) {
      if (item === tts.SynthesizeStream.END_OF_STREAM) break;
      chunks.push([...item.frame.data]);
    }

    expect(streamedTexts).toEqual([
      "[Low, steady voice! quiet description continuing well past eighty characters before closing here] Keep the lantern. ",
    ]);
    expect(chunks).toEqual([[1, 2]]);
  });

  it("ends cleanly without terminalError when aborted mid-stream (barge-in)", async () => {
    const homeTts = new HomeTTS({
      speech: {
        async *tts() {},
        async *ttsStream(_texts, signal) {
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
          throw signal.reason ?? new DOMException("Aborted", "AbortError");
        },
      },
    });

    const stream = homeTts.stream();
    stream.pushText("Hello world.");
    setTimeout(() => stream.close(), 10);

    const emitted: unknown[] = [];
    for await (const item of stream) {
      if (item === tts.SynthesizeStream.END_OF_STREAM) break;
      emitted.push(item);
    }

    expect(emitted).toEqual([]);
    expect(stream.error).toBeUndefined();
  });

  it("merges leading tag-only punctuation with following text and skips pure [SILENT] input in ttsStream", async () => {
    const streamedTexts: string[] = [];
    const homeTts = new HomeTTS({
      speech: {
        async *tts() {},
        async *ttsStream(texts) {
          for await (const chunk of texts) streamedTexts.push(chunk);
          yield new Uint8Array(new Int16Array([3, 4]).buffer);
        },
      },
    });

    const stream = homeTts.stream();
    stream.pushText("[sigh]. ");
    stream.pushText("好吧。");
    stream.endInput();
    const frames: number[][] = [];
    for await (const item of stream) {
      if (item === tts.SynthesizeStream.END_OF_STREAM) break;
      frames.push([...item.frame.data]);
    }
    expect(streamedTexts).toEqual(["[sigh]. 好吧。 "]);
    expect(frames).toEqual([[3, 4]]);

    const silentTexts: string[] = [];
    const silentTts = new HomeTTS({
      speech: {
        async *tts() {},
        async *ttsStream(texts) {
          for await (const chunk of texts) silentTexts.push(chunk);
        },
      },
    });
    const silentStream = silentTts.stream();
    silentStream.pushText("[SILENT]");
    silentStream.endInput();
    for await (const item of silentStream) {
      if (item === tts.SynthesizeStream.END_OF_STREAM) break;
    }
    expect(silentTexts).toEqual([]);
  });
});

describe("HomeSTT streaming", () => {
  class ScriptedVad extends VAD {
    label = "scripted-vad";
    constructor(private readonly events: VADEvent[], private readonly endError?: Error) {
      super({ updateInterval: 20 });
    }
    override stream(): VADStream {
      const events = this.events;
      const endError = this.endError;
      return {
        pushFrame() {},
        flush() {},
        endInput() {
          if (endError !== undefined) throw endError;
        },
        close() {},
        async *[Symbol.asyncIterator]() {
          for (const ev of events) yield ev;
        },
      } as unknown as VADStream;
    }
  }

  it("streams VAD speech frames live into speech.stt, emits INTERIM_TRANSCRIPT and FINAL_TRANSCRIPT", async () => {
    const sent: number[][] = [];
    let callbacksRef!: SttCallbacks;
    const prefix = new AudioFrame(new Int16Array(320).fill(1), 16000, 1, 320);
    const step = new AudioFrame(new Int16Array(320).fill(2), 16000, 1, 320);
    const full = new AudioFrame(new Int16Array(640).fill(3), 16000, 1, 640);

    const vad = new ScriptedVad([
      {
        type: VADEventType.START_OF_SPEECH,
        samplesIndex: 0, timestamp: 0, speechDuration: 20, silenceDuration: 0,
        frames: [prefix], probability: 0.9, inferenceDuration: 1, speaking: true,
        rawAccumulatedSilence: 0, rawAccumulatedSpeech: 20,
      },
      {
        type: VADEventType.INFERENCE_DONE,
        samplesIndex: 320, timestamp: 20, speechDuration: 40, silenceDuration: 0,
        frames: [step], probability: 0.9, inferenceDuration: 1, speaking: true,
        rawAccumulatedSilence: 0, rawAccumulatedSpeech: 40,
      },
      {
        type: VADEventType.END_OF_SPEECH,
        samplesIndex: 640, timestamp: 40, speechDuration: 0, silenceDuration: 20,
        frames: [full], probability: 0.1, inferenceDuration: 1, speaking: false,
        rawAccumulatedSilence: 20, rawAccumulatedSpeech: 0,
      },
    ]);

    const plugin = new HomeSTT({
      speech: {
        transcribe: async () => ({ text: "unused" }),
        stt: (callbacks) => {
          callbacksRef = callbacks;
          return {
            send: (pcm) => {
              sent.push([...pcm]);
              if (sent.length === 2) callbacksRef.onInterim("你");
            },
            end: async () => ({ text: "你好" }),
            close: () => {},
          };
        },
      },
      vad,
    });

    expect(plugin.capabilities).toEqual({ streaming: true, interimResults: true });
    const stream = plugin.stream();
    const types: stt.SpeechEventType[] = [];
    const texts: string[] = [];
    stream.endInput();
    for await (const ev of stream) {
      types.push(ev.type);
      const t = ev.alternatives?.[0]?.text;
      if (t) texts.push(t);
    }

    expect(sent).toHaveLength(2);
    expect(types).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
    ]);
    expect(texts).toEqual(["你", "你好"]);
  });

  it("handles locked WritableStream errors from VADStream.endInput gracefully", async () => {
    const vad = new ScriptedVad([], new TypeError("Invalid state: Cannot close a locked WritableStream"));
    const plugin = new HomeSTT({
      speech: {
        transcribe: async () => ({ text: "" }),
        stt: () => ({ send() {}, async end() { return { text: "" }; }, close() {} }),
      },
      vad,
    });
    const stream = plugin.stream();
    stream.endInput();
    const events: stt.SpeechEvent[] = [];
    for await (const ev of stream) events.push(ev);
    expect(events).toEqual([]);
    expect(stream.terminalError).toBeUndefined();
  });
});
