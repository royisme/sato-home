// The Today sheet's history (s-ui-a, the mockup's 审批/任务 tabs): today's approvals and tasks
// read straight from `ha_requests` and `ha_tasks` in code — no model shapes a date, a duration or
// a cost. Caller: run.ts hands `readHistory` to the loop as `VoiceLoopOptions.history`; voice-state's
// `readState` awaits it per snapshot build, and `toSnapshot` carries the result to the page.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { localDay } from "../reach/quiet";
import { commandSummary } from "./approval-summary";
import type { TaskLive } from "../executor/types";
import { questionOptions, riskOf, titleOf } from "./task-model";
import { readVerdictsOfDay, type HistoryVerdict } from "./verdicts";

/** One approval of the day, answered or not. `void` is a request nothing above maps (invalidated). */
export type HistoryApproval = {
  id: string;
  taskId: string;
  /** Epoch milliseconds; the row's `created_at`, the moment the ask was parked. */
  at: number;
  /** The short, language-neutral line the host speaks (approval-summary.ts). */
  summary: string;
  /** The redacted input as stored. */
  command: string;
  risk: "normal" | "high";
  decision: "allow" | "deny" | "expired" | "pending" | "void";
  /** The channel that answered; null while nobody has. */
  via: "voice" | "page" | "telegram" | null;
  /** The words a spoken answer transcribed; null unless the answer was spoken. */
  heardText: string | null;
  answeredAt: number | null;
};

/** One task of the day: what it is, how long it ran and what it cost, when the row says so. */
export type HistoryTask = {
  id: string;
  /** The title `start_task` was given (the owner's language), else the objective's first line. */
  title: string;
  /** `ha_tasks.executor`: the backend the task ran on. */
  agent: string;
  /** The raw `ha_tasks.state`. */
  status: string;
  startedAt: number;
  /** `ended_at - created_at` of the result event; null while the task has no result. */
  durationMs: number | null;
  /** The result event's `costUsd`; null while the task has no result. */
  costUsd: number | null;
  /** `last_evidence_text`: the last thing the task said. */
  summary: string | null;
  /** The pending question that replaces evidence in the controller's [tasks] line (k-answer-1). */
  question?: { text: string; options: string[] };
  /** Today's gate decisions for this task, oldest first (s-sbx-5). */
  verdicts: HistoryVerdict[];
  /** What the executor does right now (s-prog-4); only a task with a live session in this process has it. */
  live?: HistoryLive;
};

/** The running tool's name (the first pending call), its last output line and when output last moved. */
export type HistoryLive = { tool: string | undefined; line: string; movedAt: number };

/** The Today sheet's rows for one local day. `timeZone` is the configured zone, so the page
 * formats times in the owner's day, not the browser's. */
export type History = {
  day: string;
  timeZone: string;
  approvals: HistoryApproval[];
  tasks: HistoryTask[];
};

/** The most rows each list carries; the day's rest stays in the database. */
const LIMIT = 50;

/** The row status -> the decision the sheet shows; anything else (invalidated) is `void`. */
const DECISION: Record<string, HistoryApproval["decision"]> = {
  approved: "allow",
  denied: "deny",
  expired: "expired",
  pending: "pending",
};

type RequestRow = {
  id: string;
  task: string;
  kind: string;
  tool: string | null;
  input_redacted: string | null;
  status: string;
  created_at: number;
  answered_at: number | null;
  answered_via: string | null;
  heard_text: string | null;
  worktree_path: string | null;
};

type TaskRow = {
  id: string;
  objective: string;
  /** `ha_tasks.title`: NULL for a task started without one and for every row older than s-prog-5. */
  title: string | null;
  executor: string;
  state: string;
  last_evidence_text: string | null;
  created_at: number;
  ended_at: number | null;
  cost_usd: number | null;
  question_text: string | null;
  question_options: string | null;
};

const liveFields = (live: TaskLive | undefined): { live?: HistoryLive } =>
  live === undefined ? {} : { live: { tool: live.tools[0]?.kind, line: live.line, movedAt: live.movedAt } };

/** The sheet with nothing in it: what the snapshot shows before (or without) a history read. */
export function emptyHistory(nowMs: number, timeZone: string): History {
  return { day: localDay(nowMs, timeZone).day, timeZone, approvals: [], tasks: [] };
}

/** Today's approvals and tasks in the owner's zone, newest first, at most `LIMIT` of each. */
export async function readHistory(
  database: SqliteDatabase,
  nowMs: number,
  timeZone: string,
  /** The agent's home: the scope a parked call's risk is measured against. */
  root: string,
  liveOf?: (taskId: string) => TaskLive | undefined,
): Promise<History> {
  const { day, startMs, endMs } = localDay(nowMs, timeZone);
  const requests = await database.all<RequestRow>(
    `SELECT r.*, t.worktree_path FROM ha_requests r JOIN ha_tasks t ON t.id = r.task
     WHERE r.kind <> 'question' AND r.created_at >= ? AND r.created_at < ? ORDER BY r.created_at DESC LIMIT ${LIMIT}`,
    startMs,
    endMs,
  );
  const tasks = await database.all<TaskRow>(
    `SELECT t.*, q.spoken_prompt AS question_text, q.input_redacted AS question_options,
            (SELECT e.created_at FROM ha_task_events e
              WHERE e.task = t.id AND e.kind = 'result' ORDER BY e.created_at DESC LIMIT 1) AS ended_at,
            (SELECT json_extract(e.payload, '$.costUsd') FROM ha_task_events e
              WHERE e.task = t.id AND e.kind = 'result' ORDER BY e.created_at DESC LIMIT 1) AS cost_usd
       FROM ha_tasks t LEFT JOIN ha_requests q ON q.id = (
         SELECT id FROM ha_requests WHERE task = t.id AND kind = 'question' AND status = 'pending'
           AND expires_at > ? ORDER BY created_at, rowid LIMIT 1
       ) WHERE t.created_at >= ? AND t.created_at < ?
      ORDER BY t.created_at DESC LIMIT ${LIMIT}`,
    nowMs,
    startMs,
    endMs,
  );
  const verdicts = await readVerdictsOfDay(database, startMs, endMs);
  return {
    day,
    timeZone,
    approvals: requests.map((row) => ({
      id: row.id,
      taskId: row.task,
      at: row.created_at,
      summary: commandSummary(row.kind, row.tool, row.input_redacted),
      command: row.kind === "time_cap" ? "" : row.input_redacted ?? "",
      risk: riskOf(row, root),
      decision: DECISION[row.status] ?? "void",
      // Only the controller writes the column, and it writes voice or page today; telegram is the
      // channel proactive contact is growing into.
      via: row.answered_via === null ? null : (row.answered_via as HistoryApproval["via"]),
      heardText: row.heard_text,
      answeredAt: row.answered_at,
    })),
    tasks: tasks.map((row) => ({
      id: row.id,
      title: titleOf(row),
      agent: row.executor,
      status: row.state,
      startedAt: row.created_at,
      durationMs: row.ended_at === null ? null : row.ended_at - row.created_at,
      costUsd: row.cost_usd,
      summary: liveOf?.(row.id)?.report || row.last_evidence_text,
      ...(row.question_text === null ? {} : { question: {
        text: row.question_text,
        options: questionOptions(row.question_options),
      } }),
      verdicts: verdicts.get(row.id) ?? [],
      ...liveFields(liveOf?.(row.id)),
    })),
  };
}
