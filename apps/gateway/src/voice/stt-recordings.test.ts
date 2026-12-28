// k-sttrec-1: the wrapper keeps each batch-transcribed recording as a WAV with its transcript
// beside it, the newest 20, and never lets a filesystem problem change what the channel receives.
// The inner `transcribe`, `now`, `dir` and the stage sink are fakes: no model and no network (T3).
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepRecordings } from "./stt-recordings";
import { wav } from "./stt-batch";

const dirs: string[] = [];
const temporary = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ha-sttrec-"));
  dirs.push(dir);
  return dir;
};
afterEach((): void => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A stage sink that keeps every line in order. */
const sink = (stages: { stage: string; fields?: Record<string, unknown> }[]) =>
  (stage: string, fields?: Record<string, unknown>) => void stages.push({ stage, fields });

/** One second of the 16 kHz PCM the decoder gives: `audio_ms` counts 1000 for it. */
const oneSecond = () => new Int16Array(16000).fill(7);

test("a text transcript is returned unchanged and its WAV and json pair is kept", async () => {
  const dir = temporary();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const pcm = oneSecond();
  const wrapped = keepRecordings(async () => ({ text: "你在查什么" }), {
    dir,
    onStage: sink(stages),
    now: () => new Date("2026-11-14T03:39:12.037Z"),
  });
  expect(await wrapped(pcm)).toEqual({ text: "你在查什么" });
  const stamp = "2026-11-14T03-39-12-037Z";
  expect(readdirSync(dir).sort()).toEqual([`${stamp}.json`, `${stamp}.wav`]);
  expect(readFileSync(join(dir, `${stamp}.wav`)).equals(wav(pcm))).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, `${stamp}.json`), "utf8"))).toEqual({ audio_ms: 1000, text: "你在查什么" });
  expect(statSync(join(dir, `${stamp}.wav`)).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, `${stamp}.json`)).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(stages).toEqual([]); // no stage line on success, and no text or sample in one
});

test("an empty transcript writes empty, a throw writes failed and rethrows the same error", async () => {
  const dir = temporary();
  const empty = keepRecordings(async () => ({ empty: "dropped", spokenMs: 1000 }), {
    dir,
    now: () => new Date("2026-11-14T03:40:00.000Z"),
  });
  expect(await empty(oneSecond())).toEqual({ empty: "dropped", spokenMs: 1000 });
  expect(JSON.parse(readFileSync(join(dir, "2026-11-14T03-40-00-000Z.json"), "utf8")))
    .toEqual({ audio_ms: 1000, empty: true });
  const failure = new Error("gemini stt failed: 500");
  const throwing = keepRecordings(async () => {
    throw failure;
  }, { dir, now: () => new Date("2026-11-14T03:41:00.000Z") });
  await expect(throwing(oneSecond())).rejects.toBe(failure); // the same object, no message added
  expect(JSON.parse(readFileSync(join(dir, "2026-11-14T03-41-00-000Z.json"), "utf8")))
    .toEqual({ audio_ms: 1000, failed: true });
});

test("21 recordings keep the newest 20 pairs, and a foreign file in dir is never touched", async () => {
  const dir = temporary();
  writeFileSync(join(dir, "notes.txt"), "the owner's own file");
  let tick = 0;
  const wrapped = keepRecordings(async () => ({ text: "x" }), {
    dir,
    now: (): Date => new Date(Date.UTC(2026, 10, 14, 4, 0, tick++)),
  });
  for (let i = 0; i < 21; i++) await wrapped(new Int16Array(16));
  expect(readdirSync(dir)).toHaveLength(41); // 20 pairs and notes.txt
  expect(existsSync(join(dir, "2026-11-14T04-00-00-000Z.wav"))).toBe(false);
  expect(existsSync(join(dir, "2026-11-14T04-00-01-000Z.wav"))).toBe(true);
  expect(existsSync(join(dir, "2026-11-14T04-00-20-000Z.json"))).toBe(true);
  expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("the owner's own file");
});

test("a filesystem failure emits one stt_recording_failed line and returns the transcript", async () => {
  const home = temporary();
  const blocker = join(home, "blocker"); // a regular file, so mkdir under it fails
  writeFileSync(blocker, "not a directory");
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const wrapped = keepRecordings(async () => ({ text: "still works" }), {
    dir: join(blocker, "stt-recordings"),
    onStage: sink(stages),
  });
  expect(await wrapped(oneSecond())).toEqual({ text: "still works" }); // nothing throws
  expect(stages).toHaveLength(1);
  expect(stages[0]?.stage).toBe("stt_recording_failed");
  expect(typeof stages[0]?.fields?.message).toBe("string");
});
