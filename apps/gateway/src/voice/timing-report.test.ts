// Proves the timing report computes percentiles, skips rows with a null stage and keeps each stage's ends paired.
import { expect, test } from "bun:test";
import { percentile, report } from "./timing-report";
import type { TurnTiming } from "./turn-timings";

test("percentile of [1..10] at 50 is 5 and at 90 is 9", () => {
  const values = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
  expect(percentile(values, 50)).toBe(5);
  expect(percentile(values, 90)).toBe(9);
});

test("a single value is that value at every percentile", () => {
  expect(percentile([42], 50)).toBe(42);
  expect(percentile([42], 90)).toBe(42);
});

const full = (over: Partial<TurnTiming> = {}): TurnTiming => ({
  startedAt: 1_000,
  vadEndMs: 2_000,
  sttFinalMs: 100,
  llmFirstTokenMs: 200,
  ttsFirstAudioMs: 350,
  outcome: "replied",
  ...over,
});

test("report skips rows with a null stage and keeps each stage's ends paired", () => {
  const emptyFinal = full({ sttFinalMs: undefined, llmFirstTokenMs: undefined, ttsFirstAudioMs: undefined, outcome: "empty" });
  const result = report([full(), emptyFinal]);

  // The empty final has no stages, so every stage counts it out.
  expect(result.stt.n).toBe(1);
  expect(result.llm.n).toBe(1);
  expect(result.tts.n).toBe(1);
  expect(result.endToEnd.n).toBe(1);

  expect(result.stt.p50).toBe(100);
  expect(result.llm.p50).toBe(100); // 200 - 100
  expect(result.tts.p50).toBe(150); // 350 - 200
});

test("a row with an stt final but no first token counts for stt only", () => {
  const result = report([full({ llmFirstTokenMs: undefined, ttsFirstAudioMs: undefined })]);
  expect(result.stt.n).toBe(1);
  expect(result.llm.n).toBe(0);
  expect(result.tts.n).toBe(0);
  expect(result.endToEnd.n).toBe(0);
});

test("endToEnd is ttsFirstAudioMs, not a difference", () => {
  const result = report([full()]);
  expect(result.endToEnd).toEqual({ n: 1, p50: 350, p90: 350, max: 350 });
});
