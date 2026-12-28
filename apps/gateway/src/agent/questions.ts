// The question bridge (s-ask-2): the executor's `question` event (s-ask-1's ask_owner tool)
// becomes one `ha_requests` row of kind `question` and one Telegram card whose buttons carry the
// options. A tap or the owner's own words (k-answer-1) claim the row once and let the task run on;
// the answer reaches the executor as data through `handle.choose`. Nothing here approves —
// an approval answers allow or deny, a question takes an answer, and a row of one kind
// is never answered as the other (`tasks.ts` `answer` and the `ap:` buttons refuse a question).
//
// A question nobody answers ends itself: after two hours on the approval clock
// (`approvals.expireDue`, where the question branch comes first), the row expires, the task goes
// back to `running` — never `needs_attention` — and `choose(undefined)` leaves the decision to the
// executor. An unattended task's question (routine, wake) and the seventh question of one task
// within an hour end the same way at once, by code, with no card at all.
//
// s-ask-3: the question is also spoken. `register` returns the question's own words, the caller
// enqueues the notification beside the card, and an answered question's row is acknowledged: the
// owner answered it on the phone, so nothing is left to say about it.
//
// Callers: `agent/task-round.ts` registers a question; `channels/telegram/telegram-questions.ts` sends the
// card and answers a tap through `answer`; `agent/tools.ts` answers words through `answerText`;
// `real-tasks.ts` builds it beside the approvals bridge. Tests replace the database, clock and handles.

import { createHash } from "node:crypto";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { TaskEvent, TaskHandle } from "../executor/types";
import { expiryAt, type QuietHours } from "../reach/quiet";
import type { Notifier } from "../reach/notify";
import { emitAttentionChanged } from "../channels/page/attention-events";
import { UNATTENDED } from "../types";
import { ASK_TOOL } from "../executor/pi-wire";
import { stillAsked } from "./cap-question";
import { deliverAnswer } from "./question-delivery";
import { openToolCalls, questionOptions, type Rejection, type RequestRow } from "./task-model";
import { answerFact, journalIn, type CommandRef, type QuestionSnapshots } from "./task-commands";

export type AnswerTextResult = "answered" | { rejected: "none" | "changed" | "expired" | "no_text_answer" };

/** How long the owner has to answer: two hours, on the approval clock and its quiet-hours rule. */
export const QUESTION_TTL_MS = 2 * 60 * 60 * 1000;

/** The most questions one task may ask within an hour; the seventh is not shown (input-handoff). */
const HOURLY_LIMIT = 6;

const HOUR_MS = 60 * 60 * 1000;

export type QuestionEvent = Extract<TaskEvent, { type: "question" }> & { askCallId?: string; askUseSeq?: number };

type Tap = { requestId: string; revision: number; digest: string };
type Words = { taskId: string; command?: CommandRef };

/** What `register` needs: the live handle whose open question a tap or the clock must answer. */
export type QuestionContext = { handle: TaskHandle };

/** The card `channels/telegram/telegram-questions.ts` sends: everything its buttons are bound to. */
export type QuestionCard = {
  requestId: string;
  taskId: string;
  /** The revision the owner's tap must name: the row's `task_revision`. */
  revision: number;
  digest: string;
  question: string;
  options: string[];
  expiresAt: number;
};

export type QuestionBridgeOptions = {
  database: SqliteDatabase;
  /** Epoch milliseconds; a test pins the clock. */
  now(): number;
  /** `config.quietHours`: the answer window starts when they end. */
  quiet: QuietHours;
  /** The live executor handles: `answer` reaches the open question through `choose`. */
  handles?: Map<string, TaskHandle>;
  /** The notification rows: an answered question's row is acknowledged (s-ask-3). */
  notifier?: Notifier;
};

/** What the words' receipt says of a rejected claim. */
const wordsReason = (rejected: Rejection | "no_text_answer" | "changed") =>
  rejected === "changed" || rejected === "expired" || rejected === "no_text_answer" ? rejected : "none";

/** sha256 over the question, the options and the task revision the owner's tap answers. */
export const questionDigest = (question: string, options: string[], taskRevision: number): string =>
  createHash("sha256").update(JSON.stringify({ question, options, taskRevision })).digest("hex");

/** Whether a task of the conversation has a pending question, the one `answerText` claims (k-jev-1): only the brain has `answer_task`. */
export const hasOpenQuestion = async (database: SqliteDatabase, conv: string): Promise<boolean> =>
  (await database.get(
    "SELECT 1 AS open FROM ha_requests r JOIN ha_tasks t ON t.id = r.task WHERE t.conv = ? AND r.kind = 'question' AND r.status = 'pending' LIMIT 1",
    conv,
  )) !== undefined;

/** The pending question of each task, read when a controller turn begins (evo-p1-fix); a task with more than one has no entry. */
export async function questionSnapshots(database: SqliteDatabase): Promise<QuestionSnapshots> {
  const rows = await database.all<{ id: string; task: string; task_revision: number; action_digest: string }>(
    `SELECT MIN(id) AS id, task, MIN(task_revision) AS task_revision, MIN(action_digest) AS action_digest
       FROM ha_requests WHERE kind = 'question' AND status = 'pending' GROUP BY task HAVING COUNT(*) = 1`,
  );
  return new Map(rows.map((row) => [row.task, { requestId: row.id, revision: row.task_revision, digest: row.action_digest }]));
}

export class Questions {
  /** The phone's card sender: wired once the Telegram channel exists (`through`). */
  private send?: (card: QuestionCard) => Promise<boolean>;

  constructor(private readonly options: QuestionBridgeOptions) {}

  /** `channels/telegram/telegram-channel.ts` wires the sender when the channel is built; no channel, no cards. */
  through(send: (card: QuestionCard) => Promise<boolean>): void {
    this.send = send;
  }

  /**
   * One `question` event: one row of kind `question` — the options as JSON in `input_redacted`,
   * the digest over the question, the options and the new revision — and, when the owner may
   * answer, a task parked in `waiting_user` and one card. An unattended task's question and the
   * seventh within the hour are answered by policy at once: the row says so, the task runs on,
   * and the executor decides by itself.
   *
   * The question's own words are returned, so the caller can say them beside the card (s-ask-3);
   * a question answered by policy returns nothing, because nothing is said about it.
   */
  async register(taskId: string, event: QuestionEvent, ctx: QuestionContext): Promise<string | undefined> {
    const at = this.options.now();
    const card = await this.options.database.transaction(async (transaction) => {
      const task = await transaction.get<{ revision: number; started_via: string; state: string }>(
        "SELECT revision, started_via, state FROM ha_tasks WHERE id = ?",
        taskId,
      );
      if (task === undefined) throw new Error(`unknown task ${taskId}`);
      // An unattended turn's question (routine, wake — k-wake-1) is answered by policy at once.
      const unattended = (UNATTENDED as readonly string[]).includes(task.started_via);
      // A question that arrives after the owner's cancel is answered by nobody: the row dies
      // invalidated, the task keeps its `cancel_requested`, and the choose below never undoes it.
      const cancelled = task.state === "cancel_requested";
      // The rate cap, counted from the rows by code: the seventh question of one task within an
      // hour is not shown.
      const withinHour = await transaction.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM ha_requests WHERE task = ? AND kind = 'question' AND created_at > ?",
        taskId,
        at - HOUR_MS,
      );
      const busy = await transaction.get(
        "SELECT 1 FROM ha_requests WHERE task = ? AND status = 'pending' LIMIT 1", taskId,
      ) !== undefined;
      // Pi sends a separate select frame. Match its question to an unbound call in this session.
      const calls = (await openToolCalls(transaction, taskId)).open.filter((call) => call.tool === ASK_TOOL &&
        (event.askCallId === undefined || call.id === event.askCallId) &&
        (event.askUseSeq === undefined || call.seq === event.askUseSeq) &&
        (call.question === null || (call.question === event.question && call.options === JSON.stringify(event.options))));
      const call = calls.length === 1 ? calls[0] : undefined;
      const bound = call && await transaction.get(
        "SELECT 1 FROM ha_requests WHERE task = ? AND kind = 'question' AND ask_use_seq = ?", taskId, call.seq,
      );
      const byPolicy = busy || unattended || (withinHour?.count ?? 0) >= HOURLY_LIMIT;
      // The owner answers the revision this question creates, as an approval's digest does.
      const revision = busy ? task.revision : task.revision + 1;
      const digest = questionDigest(event.question, event.options, revision);
      const expiresAt = expiryAt(at, QUESTION_TTL_MS, this.options.quiet);
      await transaction.run(
        `INSERT INTO ha_requests
          (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt,
           status, expires_at, created_at, answered_at, answered_via, ask_call_id, ask_use_seq)
         VALUES (?, ?, 'question', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        event.requestId,
        taskId,
        revision,
        JSON.stringify(event.options),
        digest,
        event.question,
        cancelled ? "invalidated" : byPolicy ? "answered" : "pending",
        expiresAt,
        at,
        cancelled || byPolicy ? at : null,
        byPolicy ? "policy" : null,
        bound ? null : call?.id ?? event.askCallId ?? null,
        bound ? null : call?.seq ?? event.askUseSeq ?? null,
      );
      if (!cancelled && !busy)
        await transaction.run(
          "UPDATE ha_tasks SET state = ?, revision = ? WHERE id = ?",
          byPolicy ? "running" : "waiting_user",
          revision,
          taskId,
        );
      return cancelled
        ? undefined
        : byPolicy
          ? undefined
          : {
              requestId: event.requestId,
              taskId,
              revision,
              digest,
              question: event.question,
              options: event.options,
              expiresAt,
            };
    });
    emitAttentionChanged();
    if (card === undefined) {
      ctx.handle.choose?.(event.requestId, undefined);
      return undefined;
    }
    if (this.send !== undefined) await this.send(card);
    return event.question;
  }

  /** Whether a live handle can still receive this task's answer: the page refuses before the claim, never after. */
  canDeliver(taskId: string): boolean {
    return this.options.handles?.get(taskId)?.choose !== undefined;
  }

  /** The pending questions, oldest first: a tap re-reads its row, never trusting the wire. */
  async pending(): Promise<QuestionCard[]> {
    const rows = await this.options.database.all<{
      id: string;
      task: string;
      task_revision: number;
      action_digest: string;
      spoken_prompt: string;
      input_redacted: string | null;
      expires_at: number;
    }>(
      `SELECT id, task, task_revision, action_digest, spoken_prompt, input_redacted, expires_at
         FROM ha_requests WHERE kind = 'question' AND status = 'pending' ORDER BY created_at, rowid`,
    );
    return rows.map((row) => ({
      requestId: row.id,
      taskId: row.task,
      revision: row.task_revision,
      digest: row.action_digest,
      question: row.spoken_prompt,
      options: questionOptions(row.input_redacted),
      expiresAt: row.expires_at,
    }));
  }

  /** Words can only claim the single question still open on the task, and in a controller turn only the one open when it began. */
  async answerText(taskId: string, text: string, via: string, command?: CommandRef): Promise<AnswerTextResult> {
    const result = await this.claim({ taskId, command }, text, via);
    if (result === "answered") return result;
    return { rejected: wordsReason(result.rejected) };
  }

  async answer(
    requestId: string, option: string, expectedRevision: number, expectedDigest: string, via: string,
  ): Promise<"answered" | { rejected: Rejection }> {
    const result = await this.claim({ requestId, revision: expectedRevision, digest: expectedDigest }, option, via);
    if (result === "answered") return result;
    return { rejected: result.rejected === "no_text_answer" || result.rejected === "changed" ? "stale" : result.rejected };
  }

  /** The answer, the task transition and the controller's receipt have one commit point (evo-0b). */
  private async claim(target: Tap | Words, answer: string, via: string) {
    const decided = await this.options.database.transaction(async (tx) => {
      const at = this.options.now();
      const words = "taskId" in target;
      const rows = await tx.all<RequestRow>(words
        ? "SELECT * FROM ha_requests WHERE task = ? AND kind = 'question' AND status = 'pending' LIMIT 2"
        : "SELECT * FROM ha_requests WHERE id = ?", words ? target.taskId : target.requestId);
      const request = rows[0];
      const reject = async (rejected: Rejection | "no_text_answer" | "changed") => {
        if (words) {
          await journalIn(tx, target.command, "answer", target.taskId, answerFact(target.taskId, { rejected: wordsReason(rejected) }), at);
        }
        return { rejected };
      };
      if (!request || request.kind !== "question") return reject("unknown");
      if (rows.length !== 1) return reject("ambiguous");
      if (request.status === "expired" || (request.status === "pending" && request.expires_at <= at)) return reject("expired");
      if (request.status !== "pending") return reject("stale");
      // A controller turn's words are for the question it began with, never one raised since.
      const asked = words ? target.command?.asked : undefined;
      const snapshot = asked?.get(request.task);
      if (asked && (snapshot?.requestId !== request.id || snapshot.revision !== request.task_revision ||
        snapshot.digest !== request.action_digest)) return reject("changed");
      if (!words && (request.task_revision !== target.revision || request.action_digest !== target.digest ||
        !questionOptions(request.input_redacted).includes(answer))) return reject("stale");
      const task = await tx.get<{ state: string; revision: number }>(
        "SELECT state, revision FROM ha_tasks WHERE id = ?", request.task,
      );
      if (task?.state !== "waiting_user" || !await stillAsked(tx, request, task.revision)) return reject("stale");
      const handle = this.options.handles?.get(request.task);
      // Words with no live handle able to choose cannot be delivered: the claim would park the task as
      // "delivery uncertain", so the question stays open instead (evo-review-fixes). A tap keeps its path.
      if (words && handle?.choose === undefined) return reject("no_text_answer");
      const claimed = await tx.runCounted(
        `UPDATE ha_requests SET status = 'answered', ask_delivery = 'ready', answered_at = ?, answered_via = ?, heard_text = ?
          WHERE id = ? AND kind = 'question' AND status = 'pending' AND task_revision = ? AND expires_at > ?`,
        at, via, answer, request.id, request.task_revision, at,
      );
      const resumed = await tx.runCounted(
        // A cap still open keeps the task waiting until it settles.
        `UPDATE ha_tasks SET state = CASE WHEN EXISTS (
            SELECT 1 FROM ha_requests WHERE task = ha_tasks.id AND kind = 'time_cap' AND status = 'pending'
          ) THEN 'waiting_user' ELSE 'running' END,
            revision = revision + 1, last_evidence_text = ?, last_evidence_at = ?
          WHERE id = ? AND state = 'waiting_user' AND revision = ?`,
        `question answered: ${answer.slice(0, 200)}`, at, request.task, task.revision,
      );
      if (claimed !== 1 || resumed !== 1) throw new Error("Question claim lost its task or request");
      if (words) await journalIn(tx, target.command, "answer", request.task, answerFact(request.task, "answered"), at);
      return { task: request.task, id: request.id, revision: task.revision + 1 };
    });
    if ("rejected" in decided) return decided;
    emitAttentionChanged();
    await deliverAnswer(this.options, decided.task, decided.id, answer, decided.revision);
    emitAttentionChanged();
    return "answered" as const;
  }
}
