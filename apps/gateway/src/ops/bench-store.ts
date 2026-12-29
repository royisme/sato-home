// The Workbench's ha_bench rows (k-bench-1). bench-run.ts supplies redacted request and run text.
// Tests use the shared SQLite adapter over a temporary database.
import type { ModelThinkingLevel, StopReason } from "@earendil-works/pi-ai";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { THINKING_LEVELS } from "../config/schema";

export type BenchModel = { provider: string; model: string; thinking: typeof THINKING_LEVELS[number] };
export type BenchRequest = { system?: string; prompt: string; models: BenchModel[]; maxTokens?: number; repeats: number };

export type BenchRun = BenchModel & {
  modelIndex: number;
  repeat: number;
  status: "finished" | "error" | "stopped";
  stopReason: StopReason;
  error: string | null;
  answer: string;
  thinkingSent: ModelThinkingLevel | null;
  firstToken: number | null;
  firstAnswer: number | null;
  lastAnswer: number | null;
  total: number | null;
  textPieces: number;
  tokens: Record<"input" | "output" | "reasoning" | "cacheRead" | "cacheWrite", number | null>;
  answerTps: number | null;
  basis: "answer" | "with-thinking" | null;
  answerTpsReason: "usage_not_reported" | "too_few_text_pieces" | "span_too_short" | "output_not_above_reasoning" | null;
  reasoningUnreported: boolean;
  overallTps: number | null;
  charsPerSecond: number | null;
};

export type BenchBatch = {
  id: string;
  at: number;
  request: BenchRequest;
  runs: BenchRun[];
  endedAt: number | null;
  status: "running" | "finished" | "stopped";
};

type BenchRow = { id: string; at: number; request: string; runs: string; ended_at: number | null };

function batchOf<Run extends Omit<BenchRun, "answer">>(row: BenchRow, activeId: string | undefined) {
  // These JSON columns are written only by this store, from the corresponding typed request and runs.
  const request = JSON.parse(row.request) as BenchRequest;
  const runs = JSON.parse(row.runs) as Run[];
  const status = row.ended_at === null ? row.id === activeId ? "running" : "stopped"
    : runs.length < request.models.length * request.repeats || runs.some((run) => run.status === "stopped") ? "stopped" : "finished";
  return { id: row.id, at: row.at, request, runs, endedAt: row.ended_at, status } as const;
}

export function createBenchStore(database: SqliteDatabase) {
  return {
    insert: (id: string, at: number, request: BenchRequest) => database.run(
      "INSERT INTO ha_bench (id, at, request, runs) VALUES (?, ?, ?, '[]')", id, at, JSON.stringify(request),
    ),
    save: (id: string, runs: readonly BenchRun[], endedAt: number | null = null) => database.run(
      "UPDATE ha_bench SET runs = ?, ended_at = ? WHERE id = ?", JSON.stringify(runs), endedAt, id,
    ),
    get: async (id: string, activeId?: string): Promise<BenchBatch | undefined> => {
      const row = await database.get<BenchRow>("SELECT id, at, request, runs, ended_at FROM ha_bench WHERE id = ?", id);
      return row === undefined ? undefined : batchOf<BenchRun>(row, activeId);
    },
    list: async (activeId?: string) => {
      const rows = await database.all<BenchRow>(`SELECT id, at, request, ended_at,
        (SELECT json_group_array(json_remove(value, '$.answer')) FROM json_each(ha_bench.runs)) AS runs
        FROM ha_bench ORDER BY at DESC, rowid DESC`);
      return rows.map((row) => {
        const batch = batchOf<Omit<BenchRun, "answer">>(row, activeId);
        // Two UTF-16 units per code point at most, so a long prompt does not need a full character array.
        const prompt = Array.from(batch.request.prompt.slice(0, 400)).slice(0, 200).join("");
        return { ...batch, request: { ...batch.request, prompt } };
      });
    },
    remove: (id: string) => database.runCounted("DELETE FROM ha_bench WHERE id = ?", id),
  };
}
