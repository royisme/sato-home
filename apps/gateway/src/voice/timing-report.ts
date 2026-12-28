// The latency table of s-lat-1: pure arithmetic over TurnTiming rows, so the numbers come from
// code and never from the model. Who calls it: scripts/turn-timings.ts (the printed table).

import type { TurnTiming } from "./turn-timings";

export type StageStats = {
  /** How many rows count for this stage (only rows with both of its ends present). */
  n: number;
  p50: number;
  p90: number;
  max: number;
};

/** Nearest-rank percentile: the values sorted ascending, index ceil(p/100 * n) - 1. */
export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1];
}

/** One stage's row of the table; an empty stage has no numbers, and n says so. */
const stats = (values: number[]): StageStats =>
  values.length === 0
    ? { n: 0, p50: 0, p90: 0, max: 0 }
    : { n: values.length, p50: percentile(values, 50), p90: percentile(values, 90), max: Math.max(...values) };

/**
 * The four stages, all in ms: stt is the final after the VAD end, llm the first token after the
 * final, tts the first audio after the first token, endToEnd the first audio after the VAD end.
 * A stage counts a row only when both of its ends are present.
 */
export function report(timings: TurnTiming[]): Record<"stt" | "llm" | "tts" | "endToEnd", StageStats> {
  const stt = timings.filter((t) => t.sttFinalMs !== undefined).map((t) => t.sttFinalMs as number);
  const llm = timings
    .filter((t) => t.sttFinalMs !== undefined && t.llmFirstTokenMs !== undefined)
    .map((t) => (t.llmFirstTokenMs as number) - (t.sttFinalMs as number));
  const tts = timings
    .filter((t) => t.llmFirstTokenMs !== undefined && t.ttsFirstAudioMs !== undefined)
    .map((t) => (t.ttsFirstAudioMs as number) - (t.llmFirstTokenMs as number));
  const endToEnd = timings.filter((t) => t.ttsFirstAudioMs !== undefined).map((t) => t.ttsFirstAudioMs as number);
  return { stt: stats(stt), llm: stats(llm), tts: stats(tts), endToEnd: stats(endToEnd) };
}
