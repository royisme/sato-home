// `/verdicts [task]` (s-sbx-5, docs/auto-approval-design.md section D): the owner reads what the
// approval gate decided during a task — allow rows included — after the fact, on the phone. The
// rows are the stored `ha_verdicts` values; the command never decides anything and never changes a
// rule. Tightening stays the owner's: `homeagent config hardstop -- <pattern>` and `config domains`.
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { readVerdicts, type HistoryVerdict } from "../../agent/verdicts";
import type { Lang } from "../../voice/host-lines";
import { VERDICT_LINES } from "../../reach/verdict-lines";

const ACTION_MAX = 200;

/** The action a row names: the path of a path-bearing tool, nothing of a command or content. */
export function verdictAction(verdict: HistoryVerdict): string {
  if (verdict.path === null) return "";
  return verdict.path.replace(/\s+/g, " ").slice(0, ACTION_MAX);
}

export function verdictsText(
  taskId: string,
  verdicts: HistoryVerdict[],
  language: Lang,
): string {
  const lines = VERDICT_LINES[language];
  return [
    lines.title(taskId, verdicts.length),
    ...verdicts.map((verdict) =>
      lines.row(
        verdict.seq,
        verdict.verdict,
        verdict.layer,
        verdict.tool,
        verdictAction(verdict),
        verdict.reason ?? "",
      ),
    ),
  ].join("\n");
}

/** Never throws; an unknown task and an empty table have their own sentence. */
export function createTelegramVerdicts(deps: {
  database: SqliteDatabase;
  language(): Lang;
  limit?: number;
}): (arg?: string) => Promise<string> {
  return async (arg) => {
    const lines = VERDICT_LINES[deps.language()];
    const asked = arg?.trim();
    const task = asked === undefined || asked === ""
      ? await deps.database.get<{ id: string }>(
          "SELECT task AS id FROM ha_verdicts GROUP BY task ORDER BY MAX(created_at) DESC LIMIT 1",
        )
      : await deps.database.get<{ id: string }>("SELECT id FROM ha_tasks WHERE id = ?", asked);
    if (task === undefined) return asked === undefined || asked === "" ? lines.empty : lines.unknown(asked);
    const verdicts = await readVerdicts(deps.database, task.id, deps.limit ?? 20);
    if (verdicts.length === 0) return lines.none(task.id);
    return verdictsText(task.id, verdicts, deps.language());
  };
}
