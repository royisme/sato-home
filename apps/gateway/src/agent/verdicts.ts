// The verdict audit read (s-aud-1's table, shown by s-sbx-5's `/verdicts` and the page's task
// history): what the gate decided about each tool call of a task, allow rows too. Every field is
// the stored row; nothing here is a model's prose.
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";

export type HistoryVerdict = {
  seq: number;
  at: number;
  layer: "rule" | "reviewer" | "owner";
  verdict: "allow" | "ask" | "deny";
  class: string | null;
  tool: string;
  /** The file a path-bearing tool names; never file content, never a command or any other input. */
  path: string | null;
  reason: string | null;
  model: string | null;
  ms: number | null;
};

type Row = {
  seq: number;
  created_at: number;
  layer: HistoryVerdict["layer"];
  verdict: HistoryVerdict["verdict"];
  class: string | null;
  tool: string;
  input_redacted: string | null;
  reason: string | null;
  model: string | null;
  ms: number | null;
};

const PATH_KEYS = ["file_path", "notebook_path", "path"] as const;

/** Only the path out of the stored input: Bash and every other input text stays in the table. */
function pathOf(tool: string, inputRedacted: string | null): string | null {
  if (inputRedacted === null || tool === "Bash") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(inputRedacted);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  for (const key of PATH_KEYS) {
    const value = (parsed as Record<string, unknown>)[key];
    if (typeof value === "string") return value;
  }
  return null;
}

const toVerdict = (row: Row): HistoryVerdict => ({
  seq: row.seq,
  at: row.created_at,
  layer: row.layer,
  verdict: row.verdict,
  class: row.class,
  tool: row.tool,
  path: pathOf(row.tool, row.input_redacted),
  reason: row.reason,
  model: row.model,
  ms: row.ms,
});

/** The task's newest rows first; the table keeps every decision, so a cap comes from the caller. */
export async function readVerdicts(
  database: SqliteDatabase,
  taskId: string,
  limit = 20,
): Promise<HistoryVerdict[]> {
  const rows = await database.all<Row>(
    `SELECT seq, created_at, layer, verdict, class, tool, input_redacted, reason, model, ms
       FROM ha_verdicts WHERE task = ? ORDER BY seq DESC LIMIT ?`,
    taskId,
    limit,
  );
  return rows.map(toVerdict);
}

/** Today's verdicts grouped by task, oldest first, at most `limit` per task, for the Today sheet's task rows. */
export async function readVerdictsOfDay(
  database: SqliteDatabase,
  startMs: number,
  endMs: number,
  limit = 200,
): Promise<Map<string, HistoryVerdict[]>> {
  // The cap is per task (newest rows kept), so an early busy task cannot hide a later one.
  const rows = await database.all<Row & { task: string }>(
    `SELECT task, seq, created_at, layer, verdict, class, tool, input_redacted, reason, model, ms FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY task ORDER BY created_at DESC, seq DESC) AS n
         FROM ha_verdicts WHERE created_at >= ? AND created_at < ?
     ) WHERE n <= ? ORDER BY created_at, seq`,
    startMs,
    endMs,
    limit,
  );
  const byTask = new Map<string, HistoryVerdict[]>();
  for (const row of rows) {
    const list = byTask.get(row.task) ?? [];
    list.push(toVerdict(row));
    byTask.set(row.task, list);
  }
  return byTask;
}
