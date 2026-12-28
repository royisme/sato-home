// The commands given to a task (k-cmd-1, design K7): the receipt sentence each command tool returns,
// the `command` journal row a coordinator turn's call appends, and the steer and cancel of the SQLite
// task controller. A receipt says at once whether the change took: `applied` (done), `accepted`
// (handed to the executor, which confirms later) or `refused` (nothing changed). The journal row is
// appended in the transaction of the change it records.
//
// Callers: `agent/tools.ts` (the sentences and `CommandRef`), `agent/tasks.ts` (`steer`, `cancel`, and
// the rows of `start` through `journalIn`), `controller/tool-runtime.ts` (`receiptOf`). A test passes a temp database
// through the controller's options.

import type { SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { append, type Conv, type JournalRow } from "../coordinator/journal";
import type { TaskState } from "../types";
import { emitAttentionChanged } from "../channels/page/attention-events";
import { invalidateRequests } from "./approvals";
import {
  nextSeq,
  STEERABLE_STATES,
  TERMINAL_STATES,
  type SqliteTaskControllerOptions,
  type SteerResult,
  type TaskRow,
} from "./task-model";
import type { StartResult, TaskController } from "./tools";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { AnswerTextResult } from "./questions";

/** The question each task had pending when a controller turn began (evo-p1-fix). */
export type QuestionSnapshots = ReadonlyMap<string, { requestId: string; revision: number; digest: string }>;

/** What a controller turn adds to pi's tool API (`controller/tool-runtime.ts`). */
export type TurnApi = ToolExecutionApi & { asked?: QuestionSnapshots };

/** A command of a coordinator turn: its conversation and its id `<trigger seq>:<call number>`. */
export type CommandRef = { conv: Conv; id: string; asked?: QuestionSnapshots };

export type Verb = "start" | "steer" | "cancel" | "answer";

export type Receipt = "applied" | "accepted" | "refused";

type CancelResult = Awaited<ReturnType<TaskController["cancel"]>>;

/** The receipt word a sentence starts with; anchored, so a word later in the text never matches. */
const RECEIPT = /^(applied|accepted|refused):/;

// A boundary: the regex admits only the three receipt words.
export const receiptOf = (fact: string): Receipt | undefined => RECEIPT.exec(fact)?.[1] as Receipt | undefined;

export const startFact = (result: StartResult, title?: string): string =>
  "refused" in result
    ? `refused: ${result.refused}`
    : `applied: task ${result.taskId} started${title === undefined ? "" : ` ("${title}")`}.`;

export const steerFact = (taskId: string, result: SteerResult): string =>
  result === "conflict"
    ? `refused: task ${taskId} ended or its revision changed; nothing was sent.`
    : `accepted: task ${taskId} has the instruction; the executor reads it at its next step.`;

export const cancelFact = (taskId: string, result: CancelResult): string =>
  typeof result !== "string"
    ? `refused: ${result.refused}`
    : result === "cancelled"
      ? `applied: task ${taskId} is cancelled.`
      : `accepted: task ${taskId} was asked to stop; its end is reported when the executor confirms.`;

/** The answer tool's receipt, shared with the question transaction's journal row (k-answer-1). */
export const answerFact = (taskId: string, result: AnswerTextResult): string =>
  result === "answered" ? `applied: task ${taskId} has the owner's answer.`
    : result.rejected === "none" ? `refused: task ${taskId} has no open question.`
    : result.rejected === "changed" ? `refused: the question task ${taskId} is waiting on was not open when this turn began; nothing was sent.`
    : result.rejected === "expired" ? `refused: task ${taskId}'s question expired.`
    : `refused: task ${taskId} has no running executor that takes an answer in words; the question stays open.`;

/** The `command` row of one call; `task` is absent for a start that created none. */
export const commandRow = (command: CommandRef, verb: Verb, task: string | undefined, fact: string, at: number): JournalRow => ({
  at,
  kind: "command",
  conv: command.conv,
  ...(task === undefined ? {} : { task }),
  payload: { id: command.id, verb, receipt: receiptOf(fact), fact },
});

/**
 * Hand the owner's instruction to the executor. A redelivered `request_key` returns the first
 * result and sends nothing, and its first call's row already holds the receipt; after the final
 * result a steer is a conflict, never a resend.
 */
export async function steerTask(
  options: SqliteTaskControllerOptions,
  taskId: string,
  text: string,
  mode: "append" | "interrupt",
  expectedRevision: number,
  requestKey?: string,
  command?: CommandRef,
): Promise<SteerResult> {
  const at = options.now();
  const handle = options.handles?.get(taskId);
  const decided = await options.database.transaction(
    async (transaction): Promise<{ result: SteerResult; send: boolean }> => {
      if (requestKey !== undefined) {
        const first = await transaction.get<{ payload: string }>(
          "SELECT payload FROM ha_task_events WHERE request_key = ? AND kind = 'steer'",
          requestKey,
        );
        if (first !== undefined)
          return { result: (JSON.parse(first.payload) as { result: SteerResult }).result, send: false };
      }
      const journal = (result: SteerResult) => journalIn(transaction, command, "steer", taskId, steerFact(taskId, result), at);
      const row = await transaction.get<TaskRow>("SELECT * FROM ha_tasks WHERE id = ?", taskId);
      // A task that ended, or a revision the owner read before the last event, is a conflict.
      if (row === undefined || !STEERABLE_STATES.includes(row.state) || row.revision !== expectedRevision) {
        await journal("conflict");
        return { result: "conflict", send: false };
      }
      // Not registered yet means the launch has not handed the handle over; nothing is lost by saying so.
      const result: SteerResult = handle === undefined ? "pending" : "received";
      await transaction.run(
        "INSERT INTO ha_task_events (task, seq, kind, payload, request_key, created_at) VALUES (?, ?, 'steer', ?, ?, ?)",
        taskId,
        await nextSeq(transaction, taskId),
        JSON.stringify({ type: "steer", text, mode, result }),
        requestKey ?? null,
        at,
      );
      // An interrupt outdates every pending request: all of them were asked at or before this revision.
      if (mode === "interrupt") await invalidateRequests(transaction, taskId, row.revision + 1, at);
      await journal(result);
      return { result, send: handle !== undefined };
    },
  );
  if (mode === "interrupt" && decided.result !== "conflict") emitAttentionChanged();
  if (decided.send && handle !== undefined) await handle.steer(text, mode);
  return decided.result;
}

/**
 * Ask the executor to stop. "Stopped" is said only after the final event; here only that the
 * request was taken, and every request waiting for an answer is retired with it.
 */
export async function cancelTask(
  options: SqliteTaskControllerOptions,
  taskId: string,
  reason: string,
  expectedRevision?: number,
  command?: CommandRef,
): Promise<CancelResult> {
  const at = options.now();
  const handle = options.handles?.get(taskId);
  const result = await options.database.transaction(async (transaction): Promise<CancelResult> => {
    const decided = await cancelIn(transaction, taskId, reason, at, handle === undefined, expectedRevision);
    await journalIn(transaction, command, "cancel", taskId, cancelFact(taskId, decided), at);
    return decided;
  });
  if (result === "cancel_requested" || result === "cancelled") emitAttentionChanged();
  if (result === "cancel_requested") await handle?.cancel();
  return result;
}

/** The cancel's change inside its transaction: `cancelled` when it ended the task here and now. */
async function cancelIn(
  transaction: SqliteExecutor,
  taskId: string,
  reason: string,
  at: number,
  parkedWithoutHandle: boolean,
  expectedRevision?: number,
): Promise<CancelResult> {
  const row = await transaction.get<{ state: TaskState; revision: number }>(
    "SELECT state, revision FROM ha_tasks WHERE id = ?", taskId,
  );
  if (row === undefined) return { refused: `unknown task ${taskId}` };
  // The revision the owner read when the button was built: a task that moved since then is
  // not the task they tapped, and nothing is written (s-tg-14).
  if (expectedRevision !== undefined && row.revision !== expectedRevision) return { refused: "stale" };
  // A cancel is already on its way; a second one would only move the revision again.
  if (TERMINAL_STATES.includes(row.state) || row.state === "cancel_requested")
    return { refused: `task ${taskId} is ${row.state}` };
  // A parked task without a live executor (i61): no executor result will ever confirm a request,
  // so it ends here and now.
  const now = parkedWithoutHandle && row.state === "needs_attention";
  const revision = row.revision + 1;
  await transaction.run(
    `UPDATE ha_tasks
       SET state = ?, revision = ?, last_evidence_text = ?, last_evidence_at = ?
     WHERE id = ?`,
    now ? "cancelled" : "cancel_requested",
    revision,
    `${now ? "cancelled" : "cancel requested"}: ${reason}`,
    at,
    taskId,
  );
  // Nothing that waits for an answer may be approved after the owner stopped the task.
  await invalidateRequests(transaction, taskId, revision, at);
  return now ? "cancelled" : "cancel_requested";
}

/** Append the call's row in the caller's transaction; a call of the old conversation has none. */
export async function journalIn(
  transaction: SqliteExecutor,
  command: CommandRef | undefined,
  verb: Verb,
  task: string | undefined,
  fact: string,
  at: number,
): Promise<void> {
  if (command !== undefined) await append(transaction, commandRow(command, verb, task, fact, at));
}
