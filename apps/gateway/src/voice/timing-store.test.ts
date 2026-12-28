// Proves a saved turn timing reads back newest first with null columns as undefined.
import { expect, test } from "bun:test";
import { openDb } from "../db/open";
import { readTimings, saveTiming } from "./timing-store";
import type { TurnTiming } from "./turn-timings";

const replied: TurnTiming = {
  startedAt: 1_800_000_000_000,
  vadEndMs: 1_800_000_002_400,
  sttFinalMs: 90,
  llmFirstTokenMs: 310,
  ttsFirstAudioMs: 640,
  outcome: "replied",
};

const emptyFinal: TurnTiming = {
  startedAt: 1_800_000_100_000,
  vadEndMs: 1_800_000_101_800,
  outcome: "empty",
};

test("save then read returns the row, newest first, nulls as undefined", async () => {
  const db = await openDb(":memory:");
  try {
    await saveTiming(db.database, replied);
    await saveTiming(db.database, emptyFinal);

    expect(await readTimings(db.database, 10)).toEqual([emptyFinal, replied]);
    expect(await readTimings(db.database, 1)).toEqual([emptyFinal]);
  } finally {
    await db.close();
  }
});
