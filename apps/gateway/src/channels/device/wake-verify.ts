// Second-stage wake-word verifier on the Mac gateway: runs sherpa-onnx-node's open-vocabulary
// zh-en Zipformer KWS model (~5.4 MB int8) on the board's 2 s pre-roll PCM16 clip so everyday
// nearby speech never opens the microphone or starts paid STT. The native addon and ONNX files
// load lazily on first verification and never during tests that inject a fake spotter.
//
// Callers: `channels/device/board-link.ts`, `ops/device-config.ts`, tests.
// Test seams: `loadSpotter`, `exists`, `now`, `onStage`.

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createStageLog, type Stage } from "../../ops/log";

/** Four-byte ASCII magic (`WKV1`) that marks a board wake-verify binary frame on `/device/link`. */
export const WAKE_VERIFY_MAGIC = new Uint8Array([0x57, 0x4b, 0x56, 0x31]);
/** Header length in bytes: 4-byte magic plus 4-byte little-endian request id. */
export const WAKE_VERIFY_HEADER_BYTES = 8;
/** Audio rate expected from the board's AEC output (16 kHz mono signed PCM16). */
export const WAKE_VERIFY_SAMPLE_RATE = 16000;
/** Shortest clip accepted for verification: 0.5 s (8000 samples = 16000 bytes). */
const MIN_PCM_BYTES = 16000;
/** Longest clip accepted for verification: 3.0 s (48000 samples = 96000 bytes). */
const MAX_PCM_BYTES = 96000;
/** Trailing silence appended after the clip (0.4 s) so the streaming transducer flushes final phones. */
const TAIL_SILENCE_SAMPLES = 6400;
/** Far-field board AEC output often peaks around 300-1500/32768; boost clips below 0.25 FS up to 0.75 FS (max 20x). */
const BOOST_BELOW_PEAK = 8192;
const TARGET_PEAK = 24576;
const MAX_VERIFY_GAIN = 20;
/** Default relative directory under `<home>` where the zh-en Zipformer KWS files live. */
export const WAKE_VERIFY_MODEL_SUBDIR = join("models", "kws-zh-en-3M");

const MODEL_FILES = {
  encoder: "encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx",
  decoder: "decoder-epoch-13-avg-2-chunk-16-left-64.onnx",
  joiner: "joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx",
  tokens: "tokens.txt",
  keywords: "keywords.txt",
} as const;

/** Minimal surface of `sherpa-onnx-node` 2.0.3 (`keyword-spotter.js` + `streaming-asr.js`). */
export type KwsStream = {
  acceptWaveform(wave: { sampleRate: number; samples: Float32Array }): void;
  inputFinished(): void;
};
export type KwsSpotter = {
  createStream(): KwsStream;
  isReady(stream: KwsStream): boolean;
  decode(stream: KwsStream): void;
  getResult(stream: KwsStream): { keyword?: string };
};
export type KwsSpotterConfig = {
  featConfig: { sampleRate: number; featureDim: number };
  modelConfig: {
    transducer: { encoder: string; decoder: string; joiner: string };
    tokens: string;
    numThreads: number;
    provider: string;
    debug: number;
  };
  maxActivePaths: number;
  numTrailingBlanks: number;
  keywordsScore: number;
  keywordsThreshold: number;
  keywordsFile: string;
};

export type ParsedWakeVerifyFrame = { id: number; pcm: Int16Array };
export type WakeVerifyResult = { accept: boolean; keyword: string; ms: number; bypass?: boolean };
export type WakeVerifier = { verify(pcm: Int16Array): WakeVerifyResult };
export type WakeVerifierOptions = {
  modelDir: string;
  keywordsScore?: number;
  keywordsThreshold?: number;
  numThreads?: number;
  exists?: (path: string) => boolean;
  loadSpotter?: (config: KwsSpotterConfig) => KwsSpotter;
  now?: () => number;
  onStage?: Stage;
};

type SherpaKwsAddon = { KeywordSpotter: new (config: KwsSpotterConfig) => KwsSpotter };
type SpotterState =
  | { status: "unloaded" }
  | { status: "ready"; spotter: KwsSpotter }
  | { status: "disabled" };

const TAIL_SILENCE = new Float32Array(TAIL_SILENCE_SAMPLES);

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Returns true when `bytes` begins with the 4-byte `WKV1` wake-verify magic. */
export function isWakeVerifyFrame(bytes: Uint8Array): boolean {
  return bytes.byteLength >= WAKE_VERIFY_HEADER_BYTES && WAKE_VERIFY_MAGIC.every((b, i) => bytes[i] === b);
}

/** Parses one `WKV1` frame into its request id and 16 kHz mono PCM16 samples, or null if malformed. */
export function parseWakeVerifyFrame(bytes: Uint8Array): ParsedWakeVerifyFrame | null {
  if (!isWakeVerifyFrame(bytes)) return null;
  const pcmBytes = bytes.byteLength - WAKE_VERIFY_HEADER_BYTES;
  if (pcmBytes < MIN_PCM_BYTES || pcmBytes > MAX_PCM_BYTES || (pcmBytes & 1) !== 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const id = view.getUint32(4, true);
  const pcm = new Int16Array(pcmBytes / 2);
  for (let i = 0; i < pcm.length; i += 1) {
    pcm[i] = view.getInt16(WAKE_VERIFY_HEADER_BYTES + i * 2, true);
  }
  return { id, pcm };
}

function defaultLoadSpotter(config: KwsSpotterConfig): KwsSpotter {
  const addon: SherpaKwsAddon = createRequire(import.meta.url)("sherpa-onnx-node");
  return new addon.KeywordSpotter(config);
}

/**
 * Builds a lazy second-stage wake verifier backed by `sherpa-onnx-node`.
 * If the model directory is incomplete or fails to load, logs once and fails open (`bypass: true`)
 * so boards keep working in environments that have not installed the local KWS model.
 */
export function createWakeVerifier(options: WakeVerifierOptions): WakeVerifier {
  const exists = options.exists ?? existsSync;
  const loadSpotter = options.loadSpotter ?? defaultLoadSpotter;
  const now = options.now ?? Date.now;
  const onStage = options.onStage ?? createStageLog("channels/device/wake-verify.ts");
  const keywordsScore = options.keywordsScore ?? 1.5;
  const keywordsThreshold = options.keywordsThreshold ?? 0.2;
  const numThreads = options.numThreads ?? 4;

  let state: SpotterState = { status: "unloaded" };

  const ensureSpotter = (): KwsSpotter | undefined => {
    if (state.status === "ready") return state.spotter;
    if (state.status === "disabled") return undefined;
    const paths = {
      encoder: join(options.modelDir, MODEL_FILES.encoder),
      decoder: join(options.modelDir, MODEL_FILES.decoder),
      joiner: join(options.modelDir, MODEL_FILES.joiner),
      tokens: join(options.modelDir, MODEL_FILES.tokens),
      keywords: join(options.modelDir, MODEL_FILES.keywords),
    };
    const missing = Object.entries(paths)
      .filter(([, file]) => !exists(file))
      .map(([name]) => name);
    if (missing.length > 0) {
      state = { status: "disabled" };
      onStage("wake_verify_disabled", { reason: "missing_files", missing: missing.join(",") });
      return undefined;
    }
    try {
      const loaded = loadSpotter({
        featConfig: { sampleRate: WAKE_VERIFY_SAMPLE_RATE, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: paths.encoder, decoder: paths.decoder, joiner: paths.joiner },
          tokens: paths.tokens,
          numThreads,
          provider: "cpu",
          debug: 0,
        },
        maxActivePaths: 4,
        numTrailingBlanks: 1,
        keywordsScore,
        keywordsThreshold,
        keywordsFile: paths.keywords,
      });
      state = { status: "ready", spotter: loaded };
      onStage("wake_verify_ready", { threads: numThreads });
      return loaded;
    } catch (error) {
      state = { status: "disabled" };
      onStage("wake_verify_disabled", { reason: "load_failed", message: errorMessage(error) });
      return undefined;
    }
  };

  return {
    verify(pcm) {
      const started = now();
      const engine = ensureSpotter();
      if (engine === undefined) {
        return { accept: true, keyword: "", ms: now() - started, bypass: true };
      }
      try {
        let peak = 0;
        for (let i = 0; i < pcm.length; i += 1) {
          const abs = Math.abs(pcm[i]);
          if (abs > peak) peak = abs;
        }
        const gain = peak > 0 && peak < BOOST_BELOW_PEAK ? Math.min(MAX_VERIFY_GAIN, TARGET_PEAK / peak) : 1;
        const scale = gain / 32768;
        const samples = new Float32Array(pcm.length);
        for (let i = 0; i < pcm.length; i += 1) {
          samples[i] = Math.max(-1, Math.min(1, pcm[i] * scale));
        }
        const stream = engine.createStream();
        stream.acceptWaveform({ sampleRate: WAKE_VERIFY_SAMPLE_RATE, samples });
        stream.acceptWaveform({ sampleRate: WAKE_VERIFY_SAMPLE_RATE, samples: TAIL_SILENCE });
        stream.inputFinished();
        let keyword = "";
        while (engine.isReady(stream)) {
          engine.decode(stream);
          const result = engine.getResult(stream);
          if (typeof result.keyword === "string" && result.keyword !== "") {
            keyword = result.keyword;
            break;
          }
        }
        return { accept: keyword !== "", keyword, ms: now() - started };
      } catch (error) {
        onStage("wake_verify_error", { message: errorMessage(error) });
        return { accept: true, keyword: "", ms: now() - started, bypass: true };
      }
    },
  };
}
