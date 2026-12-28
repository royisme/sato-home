// Keeps the last 20 batch-transcribed recordings (k-sttrec-1): a wrong transcript can only be
// judged by replaying the audio, so every recording `voice/speech.ts` sends to `transcribe` is
// kept as one WAV with its transcript beside it, the newest 20, under the directory `run.ts`
// passes. Callers: `voice/speech.ts`, only when `run.ts` sets `recordingsDir`. Seams a test
// replaces: the inner `transcribe`, `now`, `dir`, `keep` and the `onStage` sink. The files are
// the owner's voice: mode 600 in a mode 700 directory, never logged and never printed (D10, E2).

import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Stage } from "../ops/log";
import type { Transcript } from "./stt";
import { wav } from "./stt-batch";

/** Only names this match are pruned; any other file in `dir` is never touched (S7). */
const RECORDING_NAME = /^(\d{4}-\d{2}-\d{2}T[\d-]+Z)\.(wav|json)$/;

/**
 * Wraps `transcribe` so each call writes its WAV and sidecar json and keeps the newest `keep`
 * stamps. A filesystem error emits one `stt_recording_failed` line and changes nothing: the
 * transcript is returned, or the inner error is rethrown unchanged (E3).
 */
export function keepRecordings(
  transcribe: (pcm: Int16Array) => Promise<Transcript>,
  options: { dir: string; keep?: number; onStage?: Stage; now?: () => Date },
): (pcm: Int16Array) => Promise<Transcript> {
  const keep = options.keep ?? 20;
  const now = options.now ?? ((): Date => new Date());
  /** Writes the pair for one call and prunes; any filesystem failure is one stage line (E3). */
  const record = (pcm: Int16Array, json: string): void => {
    try {
      mkdirSync(options.dir, { recursive: true, mode: 0o700 });
      chmodSync(options.dir, 0o700);
      const stamp = now().toISOString().replace(/[:.]/g, "-");
      writeFileSync(join(options.dir, `${stamp}.wav`), wav(pcm), { mode: 0o600 });
      writeFileSync(join(options.dir, `${stamp}.json`), json, { mode: 0o600 });
      // The greatest `keep` stamps stay: for this format, string order is date order.
      const kept = new Set(
        [...new Set(readdirSync(options.dir)
          .map((name) => RECORDING_NAME.exec(name)?.[1])
          .flatMap((found) => (found === undefined ? [] : [found])))]
          .sort()
          .slice(-keep),
      );
      for (const name of readdirSync(options.dir)) {
        const fileStamp = RECORDING_NAME.exec(name)?.[1];
        if (fileStamp !== undefined && !kept.has(fileStamp)) rmSync(join(options.dir, name));
      }
    } catch (error) {
      options.onStage?.("stt_recording_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };
  return async (pcm) => {
    // 16 samples a millisecond, the rate of the 16 kHz PCM the decoder gives (stt-batch.ts:14).
    const audioMs = Math.round(pcm.length / 16);
    try {
      const transcript = await transcribe(pcm);
      record(pcm, JSON.stringify(
        "text" in transcript ? { audio_ms: audioMs, text: transcript.text } : { audio_ms: audioMs, empty: true },
      ));
      return transcript;
    } catch (error) {
      record(pcm, JSON.stringify({ audio_ms: audioMs, failed: true }));
      throw error;
    }
  };
}
