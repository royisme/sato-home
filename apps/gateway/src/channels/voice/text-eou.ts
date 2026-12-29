// In-process text end-of-turn detector for voice rooms: livekit/turn-detector v0.4.1-intl
// (`onnx/model_q8.onnx`) run on `onnxruntime-node` behind `@livekit/agents`' `_TurnDetector` contract, with
// the Qwen2 tokenizer of `qwen2-bpe.ts`, so no Python server, port or new package is needed. The model
// files are found on disk; when they are absent the room keeps VAD-only endpointing.
//
// Callers: `channels/voice/session.ts` and tests. Tests pass `modelDir`, and `env`/`home` to
// `resolveTextEouPaths`. Utterance text is never logged (E2).

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getBaseLanguage, type llm, type voice } from "@livekit/agents";
import { InferenceSession, Tensor } from "onnxruntime-node";
import type { Stage } from "../../ops/log";
import { formatTurnsForEou, loadQwen2Tokenizer, type EouTurn } from "./qwen2-bpe";

/** LiveKit's `_TurnDetector` (not exported by name), taken from the session options it is passed in. */
export type TextTurnDetector = Extract<
  NonNullable<NonNullable<voice.AgentSessionOptions["turnHandling"]>["turnDetection"]>,
  { predictEndOfTurn: unknown }
>;

/** End-of-turn probability under which LiveKit waits its longer delay; separates our zh/en/fr cases (the model's own per-language values, about 0.01, cut sentences short). */
export const DEFAULT_TEXT_EOU_THRESHOLD = 0.1;

/** Languages of livekit/turn-detector v0.4.1-intl (its `languages.json`). */
export const SUPPORTED_EOU_LANGUAGES = new Set(["zh", "en", "fr", "de", "es", "it", "pt", "nl", "ja", "ko", "ru", "tr", "id", "hi"]);

/** Token window of LiveKit's plugin (`MAX_HISTORY_TOKENS`); the tokenizer truncates from the left. */
const MAX_TOKENS = 128;
const ONNX_FILE = join("onnx", "model_q8.onnx");
const TOKENIZER_FILE = "tokenizer.json";
const HF_SNAPSHOTS = join(".cache", "huggingface", "hub", "models--livekit--turn-detector", "snapshots");

export type TextEouPaths = { onnxPath: string; tokenizerPath: string };

export type LoadTextEouOptions = { modelDir?: string; threshold?: number; onStage?: Stage };

/** The model files: `modelDir` alone when given, else HOMEAGENT_TEXT_EOU_DIR, ~/.homeagent/models/text-eou, then the Hugging Face cache. */
export function resolveTextEouPaths(
  modelDir?: string,
  env: Partial<Record<string, string>> = process.env,
  home = homedir(),
): TextEouPaths | undefined {
  const snapshots = join(home, HF_SNAPSHOTS);
  const candidates = modelDir !== undefined
    ? [modelDir]
    : [
        env.HOMEAGENT_TEXT_EOU_DIR,
        join(home, ".homeagent", "models", "text-eou"),
        ...(existsSync(snapshots) ? readdirSync(snapshots).map((s) => join(snapshots, s)) : []),
      ];
  const dir = candidates.find((d) => d !== undefined && existsSync(join(d, ONNX_FILE)) && existsSync(join(d, TOKENIZER_FILE)));
  return dir === undefined ? undefined : { onnxPath: join(dir, ONNX_FILE), tokenizerPath: join(dir, TOKENIZER_FILE) };
}

// Our STT reports "und" (speech-plugins.ts): an unknown language is scored like a supported one.
const supports = (language?: string) =>
  language === undefined || language === "und" || SUPPORTED_EOU_LANGUAGES.has(getBaseLanguage(language).toLowerCase());

/** The user and assistant text of a LiveKit chat; system and developer prompts never reach the model. */
const chatTurns = (chatCtx: llm.ChatContext): EouTurn[] =>
  chatCtx.items.flatMap((item): EouTurn[] =>
    item.type === "message" && (item.role === "user" || item.role === "assistant") && item.textContent
      ? [{ role: item.role, content: item.textContent }]
      : []);

/** Load the detector; throws when the model files are missing or the ONNX session cannot start. */
export async function loadTextEou(options: LoadTextEouOptions = {}): Promise<TextTurnDetector> {
  const paths = resolveTextEouPaths(options.modelDir);
  if (paths === undefined) throw new Error("text EOU model files not found");
  const threshold = options.threshold ?? DEFAULT_TEXT_EOU_THRESHOLD;
  const tokenizer = loadQwen2Tokenizer(paths.tokenizerPath);
  const session = await InferenceSession.create(paths.onnxPath, {
    executionProviders: [{ name: "cpu" }],
    intraOpNumThreads: 4,
    interOpNumThreads: 1,
    executionMode: "sequential",
    extra: { session: { dynamic_block_base: "4" } },
  });

  // One ONNX session: runs are chained so two rooms never call `session.run` at once.
  let queue: Promise<unknown> = Promise.resolve();
  const infer = (text: string): Promise<number> => {
    const ids = tokenizer.encode(text).slice(-MAX_TOKENS);
    const run = queue.then(async () => {
      const out = await session.run({ input_ids: new Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]) });
      const prob = out.prob?.data;
      if (!(prob instanceof Float32Array) || prob.length === 0) throw new Error("text EOU output has no prob");
      return prob[prob.length - 1];
    });
    queue = run.catch(() => undefined);
    return run;
  };
  await infer(formatTurnsForEou([{ role: "user", content: "hello" }]));

  return {
    model: "livekit/turn-detector v0.4.1-intl",
    provider: "homeagent",
    unlikelyThreshold: async (language) => (supports(language) ? threshold : undefined),
    supportsLanguage: async (language) => supports(language),
    predictEndOfTurn: async (chatCtx) => {
      const turns = chatTurns(chatCtx).slice(-6);
      if (!turns.some((t) => /[\p{L}\p{N}]/u.test(t.content))) return 1;
      const started = performance.now();
      try {
        const prob = await infer(formatTurnsForEou(turns));
        options.onStage?.("text_eou", { prob: Math.round(prob * 1000) / 1000, ms: Math.round(performance.now() - started), turns: turns.length });
        return prob;
      } catch (error) {
        // A failed inference ends the turn as VAD would, so the room never stalls on the detector.
        options.onStage?.("text_eou_failed", { message: error instanceof Error ? error.message : String(error) });
        return 1;
      }
    },
  };
}

/** The detector, or undefined (with one stage line) when its files are absent or fail to load. */
export async function loadTextEouIfAvailable(options: LoadTextEouOptions = {}, onStage?: Stage): Promise<TextTurnDetector | undefined> {
  const stage = onStage ?? options.onStage;
  if (resolveTextEouPaths(options.modelDir) === undefined) {
    stage?.("text_eou_off", { reason: "model_missing" });
    return undefined;
  }
  try {
    const detector = await loadTextEou({ ...options, onStage: stage });
    stage?.("text_eou_ready", { threshold: options.threshold ?? DEFAULT_TEXT_EOU_THRESHOLD });
    return detector;
  } catch (error) {
    stage?.("text_eou_off", { reason: "load_failed", message: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}
