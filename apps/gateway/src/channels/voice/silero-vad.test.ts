// Purpose: integration tests for `loadSileroVad` using the real bundled Silero VAD v6.3 ONNX weights and LiveKit `VADStream` inference.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { initializeLogger, VADEventType } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SILERO_VAD_OPTIONS,
  loadSileroVad,
  SILERO_VAD_MODEL_PATH,
  SILERO_VAD_MODEL_SHA256,
} from "./silero-vad";

initializeLogger({ pretty: false, level: "silent" });

describe("loadSileroVad (Silero VAD v6.3)", () => {
  test("bundled model file matches the expected v6.3 SHA-256", () => {
    const hash = createHash("sha256").update(readFileSync(SILERO_VAD_MODEL_PATH)).digest("hex");
    expect(hash).toBe(SILERO_VAD_MODEL_SHA256);
  });

  test("default factory loads v6.3 and streams real CPU inference without false triggers on silence", async () => {
    const vad = await loadSileroVad();
    expect(vad.label).toBe("silero.VAD");
    expect(vad.minSilenceDuration).toBe(DEFAULT_SILERO_VAD_OPTIONS.minSilenceDuration);

    const stream = vad.stream();
    const frameCount = 12;
    const silentSamples = new Int16Array(512);
    for (let i = 0; i < frameCount; i += 1) {
      stream.pushFrame(new AudioFrame(silentSamples, 16_000, 1, silentSamples.length));
    }

    const probabilities: number[] = [];
    let sawSpeechStart = false;
    try {
      for await (const event of stream) {
        if (event.type === VADEventType.START_OF_SPEECH) sawSpeechStart = true;
        if (event.type === VADEventType.INFERENCE_DONE) {
          probabilities.push(event.probability);
          if (probabilities.length >= frameCount) break;
        }
      }
    } finally {
      stream.close();
    }

    expect(probabilities).toHaveLength(frameCount);
    expect(sawSpeechStart).toBe(false);
    for (const p of probabilities) {
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThan(0.1);
    }
  });

  test("forwards option overrides to the constructed LiveKit VAD", async () => {
    const vad = await loadSileroVad({ minSilenceDuration: 420, activationThreshold: 0.45 });
    expect(vad.minSilenceDuration).toBe(420);
  });

  test("rejects when modelPath does not exist", async () => {
    await expect(loadSileroVad({ modelPath: "/nonexistent/silero_vad_missing.onnx" })).rejects.toThrow();
  });
});
