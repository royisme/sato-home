// ha_turn_timings rows (s-lat-1): one INSERT per finished user turn, read back newest first for
// the report. Who calls it: run.ts passes `saveTiming` into startVoiceLoop; scripts/turn-timings.ts
// reads. A failed insert is the caller's stage line (`timing_failed`), never a broken turn.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { TurnTiming } from "./turn-timings";

/** Write one timing row; the stage columns the turn never reached are NULL. */
export async function saveTiming(database: Pick<SqliteDatabase, "run">, timing: TurnTiming): Promise<void> {
  await database.run(
    `INSERT INTO ha_turn_timings
       (started_at, vad_end_ms, stt_final_ms, llm_first_token_ms, tts_first_audio_ms, outcome)
     VALUES (?, ?, ?, ?, ?, ?)`,
    timing.startedAt,
    timing.vadEndMs,
    timing.sttFinalMs ?? null,
    timing.llmFirstTokenMs ?? null,
    timing.ttsFirstAudioMs ?? null,
    timing.outcome,
  );
}

type TimingRow = {
  started_at: number;
  vad_end_ms: number;
  stt_final_ms: number | null;
  llm_first_token_ms: number | null;
  tts_first_audio_ms: number | null;
  outcome: TurnTiming["outcome"];
};

/** The newest `limit` timing rows, newest first; a NULL stage column reads back as undefined. */
export async function readTimings(database: Pick<SqliteDatabase, "all">, limit: number): Promise<TurnTiming[]> {
  const rows = await database.all<TimingRow>(
    `SELECT started_at, vad_end_ms, stt_final_ms, llm_first_token_ms, tts_first_audio_ms, outcome
       FROM ha_turn_timings ORDER BY id DESC LIMIT ?`,
    limit,
  );
  return rows.map((row) => ({
    startedAt: row.started_at,
    vadEndMs: row.vad_end_ms,
    sttFinalMs: row.stt_final_ms ?? undefined,
    llmFirstTokenMs: row.llm_first_token_ms ?? undefined,
    ttsFirstAudioMs: row.tts_first_audio_ms ?? undefined,
    outcome: row.outcome,
  }));
}
