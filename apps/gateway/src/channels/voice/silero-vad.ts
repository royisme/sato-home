// Loads the repository-managed Silero VAD v6.3 ONNX model into `@livekit/agents-plugin-silero`'s
// `VAD` implementation so voice rooms use v6.3 without patching `node_modules` (M3).
//
// Callers: `channels/voice/session.ts` and tests. Tests may override `modelPath` or VAD options
// through `loadSileroVad`.

import { fileURLToPath } from "node:url";
import type { VAD } from "@livekit/agents";
import { VAD as SileroVAD } from "@livekit/agents-plugin-silero";
import { InferenceSession } from "onnxruntime-node";

export type SileroVadOptions = ConstructorParameters<typeof SileroVAD>[1];

export type LoadSileroVadOptions = Partial<SileroVadOptions> & {
  modelPath?: string;
};

/** Official `snakers4/silero-vad` v6.3 ONNX weights bundled alongside this module. */
export const SILERO_VAD_MODEL_PATH = fileURLToPath(new URL("./silero_vad_v63.onnx", import.meta.url));

/** Expected SHA-256 of `silero_vad_v63.onnx` from the `snakers4/silero-vad` v6.3 release. */
export const SILERO_VAD_MODEL_SHA256 = "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31";

/** Default LiveKit Silero VAD options matching `@livekit/agents-plugin-silero@1.9.5` (`vad.js:12-21`). */
export const DEFAULT_SILERO_VAD_OPTIONS: SileroVadOptions = {
  minSpeechDuration: 50,
  minSilenceDuration: 550,
  prefixPaddingDuration: 500,
  maxBufferedSpeech: 60_000,
  activationThreshold: 0.5,
  sampleRate: 16_000,
  forceCPU: true,
};

/** Load Silero VAD v6.3 into a LiveKit `VAD` instance using sequential single-thread CPU inference. */
export async function loadSileroVad(options: LoadSileroVadOptions = {}): Promise<VAD> {
  const { modelPath = SILERO_VAD_MODEL_PATH, ...overrides } = options;
  const merged: SileroVadOptions = { ...DEFAULT_SILERO_VAD_OPTIONS, ...overrides };
  // Matches `@livekit/agents-plugin-silero@1.9.5` (`onnx_model.js:3-10`) ONNX session settings.
  const session = await InferenceSession.create(modelPath, {
    interOpNumThreads: 1,
    intraOpNumThreads: 1,
    executionMode: "sequential",
    executionProviders: merged.forceCPU ? [{ name: "cpu" }] : undefined,
  });
  return new SileroVAD(session, merged);
}
