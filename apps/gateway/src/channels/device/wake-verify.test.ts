// Purpose: unit tests for wake-verify frame parsing and sherpa-onnx-node Stage 2 wake verification (lazy load, accept/reject, missing model bypass, error bypass, malformed frames) without loading any ONNX model.

import { describe, expect, test } from "bun:test";
import {
  createWakeVerifier,
  isWakeVerifyFrame,
  parseWakeVerifyFrame,
  WAKE_VERIFY_HEADER_BYTES,
  WAKE_VERIFY_MAGIC,
  type KwsSpotter,
  type KwsSpotterConfig,
  type KwsStream,
} from "./wake-verify";

function buildFrame(id: number, samples: number[]): Uint8Array {
  const buf = new Uint8Array(WAKE_VERIFY_HEADER_BYTES + samples.length * 2);
  buf.set(WAKE_VERIFY_MAGIC, 0);
  const view = new DataView(buf.buffer);
  view.setUint32(4, id, true);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(WAKE_VERIFY_HEADER_BYTES + i * 2, samples[i], true);
  }
  return buf;
}

/** Fake shaped after sherpa-onnx-node 2.0.3 `keyword-spotter.js` + `streaming-asr.js`. */
function makeFakeSpotter(keyword: string, throwOnDecode = false) {
  const chunks: Float32Array[] = [];
  let finished = false;
  let steps = 2;
  const spotter: KwsSpotter = {
    createStream(): KwsStream {
      steps = 2;
      return {
        acceptWaveform(wave) {
          chunks.push(wave.samples);
        },
        inputFinished() {
          finished = true;
        },
      };
    },
    isReady() {
      return steps > 0;
    },
    decode() {
      if (throwOnDecode) throw new Error("onnx decode boom");
      steps -= 1;
    },
    getResult() {
      return steps === 0 ? { keyword } : { keyword: "" };
    },
  };
  return { spotter, chunks, isFinished: () => finished };
}

describe("parseWakeVerifyFrame", () => {
  test("parses a valid WKV1 frame with non-zero byteOffset", () => {
    const samples = Array.from({ length: 8000 }, (_, i) => (i % 2 === 0 ? 1234 : -4321));
    const raw = buildFrame(42, samples);
    const padded = new Uint8Array(raw.byteLength + 5);
    padded.set(raw, 5);
    const slice = padded.subarray(5);

    expect(isWakeVerifyFrame(slice)).toBe(true);
    const parsed = parseWakeVerifyFrame(slice);
    expect(parsed).not.toBeNull();
    expect(parsed!.id).toBe(42);
    expect(parsed!.pcm.length).toBe(8000);
    expect(parsed!.pcm[0]).toBe(1234);
    expect(parsed!.pcm[1]).toBe(-4321);
  });

  test("rejects wrong magic, too-short, odd-length, and oversized frames", () => {
    const badMagic = buildFrame(1, new Array(8000).fill(0));
    badMagic[0] = 0x00;
    expect(isWakeVerifyFrame(badMagic)).toBe(false);
    expect(parseWakeVerifyFrame(badMagic)).toBeNull();

    const tooShort = buildFrame(2, new Array(100).fill(0));
    expect(parseWakeVerifyFrame(tooShort)).toBeNull();

    const odd = new Uint8Array(WAKE_VERIFY_HEADER_BYTES + 16001);
    odd.set(WAKE_VERIFY_MAGIC, 0);
    expect(parseWakeVerifyFrame(odd)).toBeNull();

    const tooLong = new Uint8Array(WAKE_VERIFY_HEADER_BYTES + 96002);
    tooLong.set(WAKE_VERIFY_MAGIC, 0);
    expect(parseWakeVerifyFrame(tooLong)).toBeNull();
  });
});

describe("createWakeVerifier", () => {
  test("accepts when spotter returns a keyword and rejects when empty", () => {
    const configs: KwsSpotterConfig[] = [];
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const fakeAccept = makeFakeSpotter("HI_LUKA");
    let tick = 100;
    const verifier = createWakeVerifier({
      modelDir: "/tmp/kws-model",
      exists: () => true,
      loadSpotter: (cfg) => {
        configs.push(cfg);
        return fakeAccept.spotter;
      },
      now: () => (tick += 10),
      onStage: (stage, fields) => stages.push({ stage, fields }),
    });

    expect(configs.length).toBe(0);
    const pcm = new Int16Array([16384, -16384, 0]);
    const res = verifier.verify(pcm);
    expect(res).toEqual({ accept: true, keyword: "HI_LUKA", ms: 10 });
    expect(configs.length).toBe(1);
    expect(configs[0].keywordsScore).toBe(1.5);
    expect(configs[0].keywordsThreshold).toBe(0.2);
    expect(fakeAccept.isFinished()).toBe(true);
    expect(fakeAccept.chunks.length).toBe(2);
    expect(fakeAccept.chunks[0][0]).toBeCloseTo(0.5, 4);
    expect(fakeAccept.chunks[0][1]).toBeCloseTo(-0.5, 4);
    expect(fakeAccept.chunks[1].length).toBe(6400);
    expect(stages.some((s) => s.stage === "wake_verify_ready")).toBe(true);

    const fakeReject = makeFakeSpotter("");
    const rejectVerifier = createWakeVerifier({
      modelDir: "/tmp/kws-model",
      exists: () => true,
      loadSpotter: () => fakeReject.spotter,
      now: () => 0,
      onStage: () => {},
    });
    expect(rejectVerifier.verify(pcm)).toEqual({ accept: false, keyword: "", ms: 0 });
  });

  test("boosts quiet far-field PCM up to 20x while leaving silence at zero", () => {
    const fake = makeFakeSpotter("HI_LUKA");
    const verifier = createWakeVerifier({
      modelDir: "/tmp/kws-model",
      exists: () => true,
      loadSpotter: () => fake.spotter,
      now: () => 0,
      onStage: () => {},
    });

    verifier.verify(new Int16Array([600, -600, 0]));
    expect(fake.chunks[0][0]).toBeCloseTo((600 * 20) / 32768, 4);
    expect(fake.chunks[0][1]).toBeCloseTo((-600 * 20) / 32768, 4);

    verifier.verify(new Int16Array([2000, -2000, 0]));
    expect(fake.chunks[2][0]).toBeCloseTo(0.75, 4);
    expect(fake.chunks[2][1]).toBeCloseTo(-0.75, 4);

    verifier.verify(new Int16Array([0, 0, 0]));
    expect(fake.chunks[4][0]).toBe(0);
  });

  test("fails open with bypass when model files are missing or decode throws", () => {
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const missing = createWakeVerifier({
      modelDir: "/tmp/does-not-exist",
      exists: () => false,
      now: () => 0,
      onStage: (stage, fields) => stages.push({ stage, fields }),
    });
    expect(missing.verify(new Int16Array(10))).toEqual({ accept: true, keyword: "", ms: 0, bypass: true });
    expect(missing.verify(new Int16Array(10))).toEqual({ accept: true, keyword: "", ms: 0, bypass: true });
    expect(stages.filter((s) => s.stage === "wake_verify_disabled").length).toBe(1);

    const errStages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const broken = createWakeVerifier({
      modelDir: "/tmp/kws-model",
      exists: () => true,
      loadSpotter: () => makeFakeSpotter("", true).spotter,
      now: () => 0,
      onStage: (stage, fields) => errStages.push({ stage, fields }),
    });
    expect(broken.verify(new Int16Array(10))).toEqual({ accept: true, keyword: "", ms: 0, bypass: true });
    expect(errStages.some((s) => s.stage === "wake_verify_error")).toBe(true);
  });

  test("constructs safely with default seams when model directory is absent", () => {
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const verifier = createWakeVerifier({
      modelDir: "/tmp/homeagent-no-such-kws-model-dir",
      onStage: (stage, fields) => stages.push({ stage, fields }),
    });
    const res = verifier.verify(new Int16Array(10));
    expect(res.accept).toBe(true);
    expect(res.bypass).toBe(true);
    expect(stages[0]?.stage).toBe("wake_verify_disabled");
  });
});
