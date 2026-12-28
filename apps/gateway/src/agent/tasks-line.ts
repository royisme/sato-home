// The [tasks] line of an owner turn (s-ctx-1): the task facts the voice model may state, computed
// from the same rows as the Today sheet (`history.ts`), never written by the model. Each task
// carries its title beside its state, so the controller can name the work the owner asks about
// (k-tasktitle-1).
//
// Callers: `run.ts` builds `tasksLineFrom` for `owner-turn.ts`, and `voice-loop.ts` for the
// background turns.

import type { History } from "./history";
import { TERMINAL_STATES } from "./task-model";

/** A pending question replaces the last evidence so an owner turn knows what it answers (k-answer-1). */
export type TaskLineRow = { id: string; status: string; title: string; evidence: string; question?: { text: string; options: string[] } };

/** The title names the task; a long one is cut so one task does not fill the line. */
const TITLE_CUT = 60;
/** Ordinary evidence stays short. */
const EVIDENCE_CUT = 80;
/** A question includes its suggestions and gets room for the owner to answer in words. */
const QUESTION_CUT = 200;

/** Undefined for no tasks: the turn then carries no line. */
export function tasksLine(rows: TaskLineRow[], pendingCount: number): string | undefined {
  if (rows.length === 0) return undefined;
  const tasks = rows.map((row) => {
    const evidence = row.question === undefined ? row.evidence.slice(0, EVIDENCE_CUT)
      : `question: ${row.question.text} (suggested: ${row.question.options.join(" | ")})`.slice(0, QUESTION_CUT);
    return `${row.id} ${row.status} "${row.title.slice(0, TITLE_CUT)}"${evidence === "" ? "" : `: ${evidence}`}`;
  }).join("; ");
  return `[tasks] ${tasks}${pendingCount > 0 ? `; approvals waiting: ${pendingCount}` : ""}`;
}

/** The line from today's history: the tasks that are not over, and the approvals nobody answered. */
export const tasksLineOf = (history: History): string | undefined =>
  tasksLine(
    history.tasks
      .filter((task) => !(TERMINAL_STATES as readonly string[]).includes(task.status))
      .map((task) => ({ id: task.id, status: task.status, title: task.title, evidence: task.summary ?? "",
        ...(task.status === "waiting_user" && task.question !== undefined ? { question: task.question } : {}) })),
    history.approvals.filter((approval) => approval.decision === "pending").length,
  );

/** The [tasks] line of a turn (s-ctx-1) read from the history at `now`: a failed read gives no line, the turn still runs. */
export const tasksLineFrom = (
  history: (nowMs: number) => History | Promise<History>,
  now: () => number,
) => async (): Promise<string | undefined> => {
  try {
    return tasksLineOf(await history(now()));
  } catch {
    return undefined;
  }
};
