// Reads pending owner requests and tasks needing attention across conversations (k-pagefile-1).
// The conversation door calls readAttention; tests supply its SQLite database through that door.
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { commandSummary } from "../../agent/approval-summary";
import { questionOptions } from "../../agent/task-model";

/** The question preview includes the ellipsis within the card's limit. */
const QUESTION_CHARS = 80;

/** The longest objective a task that waits for the owner shows on the page. */
const OBJECTIVE_CHARS = 200;

/** One request waiting for the owner: the row of `ha_requests` with its task's conversation, not `PendingRequest`. */
export type AskingRequest = {
  id: string;
  task: string;
  /** The conversation the task was started in; null for a task the old conversation started. */
  conv: string | null;
  kind: string;
  summary: string;
  prompt?: string;
  schema?: "choice.v1";
  options?: string[];
  revision: number;
  digest: string;
  deadlineAt: number;
  at: number;
};

/** One task that waits for the owner: `needs_attention` means it stopped and needs a word. */
export type WaitingTask = { id: string; conv: string | null; objective: string; at: number };

/** What waits for the owner in every conversation, addressable or not: an approval is answered from any room. */
export type Attention = { requests: AskingRequest[]; tasks: WaitingTask[] };

/** A `ha_requests` row joined to its task's conversation. */
type RequestRow = {
  id: string;
  task: string;
  conv: string | null;
  kind: string;
  spoken_prompt: string;
  tool: string | null;
  input_redacted: string | null;
  task_revision: number;
  action_digest: string;
  expires_at: number;
  created_at: number;
};

/** A `ha_tasks` row in `needs_attention`. */
type TaskRow = { id: string; conv: string | null; objective: string; created_at: number };

/** The page's own read, oldest first; Telegram cards, voice asks and answering stay unchanged. */
export async function readAttention(database: SqliteDatabase, now = Date.now()): Promise<Attention> {
  const requests = await database.all<RequestRow>(
    `SELECT r.id, r.task, t.conv, r.kind, r.tool, r.input_redacted, r.task_revision, r.action_digest,
            r.spoken_prompt, r.expires_at, r.created_at
       FROM ha_requests r JOIN ha_tasks t ON t.id = r.task
      WHERE r.status = 'pending' AND r.expires_at > ?
      ORDER BY r.created_at, r.rowid`,
    now,
  );
  const tasks = await database.all<TaskRow>(
    `SELECT id, conv, objective, created_at FROM ha_tasks WHERE state = 'needs_attention' ORDER BY created_at, rowid`,
  );
  return {
    requests: requests.map((row) => ({
      id: row.id,
      task: row.task,
      conv: row.conv,
      kind: row.kind,
      ...(row.kind === "question" ? {
        summary: row.spoken_prompt.length <= QUESTION_CHARS ? row.spoken_prompt
          : `${row.spoken_prompt.slice(0, QUESTION_CHARS - 1)}…`,
        prompt: row.spoken_prompt,
        schema: "choice.v1" as const,
        options: questionOptions(row.input_redacted),
      } : { summary: commandSummary(row.kind, row.tool, row.input_redacted) }),
      revision: row.task_revision,
      digest: row.action_digest,
      deadlineAt: row.expires_at,
      at: row.created_at,
    })),
    tasks: tasks.map((row) => ({
      id: row.id,
      conv: row.conv,
      objective: row.objective.slice(0, OBJECTIVE_CHARS),
      at: row.created_at,
    })),
  };
}
