// The approval bridge: the executor's `approval_request` event becomes a `ha_requests` row with a
// digest, a redacted input and a deadline, and the row's two endings move the task and deny the
// parked `canUseTool`. Callers: `agent/run-task.ts` (m2-e) registers an approval and the time cap; `reach/contact.ts`
// (r-b) and recovery expire. The controller's `answer` closes one from the owner's side.
// A row of another kind is never an approval: a question (s-ask-2) expires into a running task.

import { createHash } from "node:crypto";
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import type { TaskEvent, TaskHandle } from "../executor/types";
import { expiryAt, type QuietHours } from "../reach/quiet";
import { config } from "../config";
import { emitAttentionChanged } from "../channels/page/attention-events";
import { invalidateQuestions, releaseQuestions } from "./cap-question";
import { FIXED_LINES } from "../voice/fixed-lines";
import type { Lang } from "../voice/host-lines";
import { safePath } from "../voice/line-text";
import { grantAuditFields, grantPathOf, grantPathOfInput, GRANT_VIA_TIMEOUT } from "./grant-audit";
import { cleanupExpiredProposals, expireProposalInTx } from "./proposals";
import { UNATTENDED } from "../types";
import { TERMINAL_SQL } from "./task-model";

/** The per-task cap before the owner is asked for another hour (architecture 7). */
export const TIME_CAP_MS = 60 * 60 * 1000;
/** Durable time_cap inputs. Older cards have NULL and cannot prove an hour was requested. */
export const HOUR_CAP_INPUT = '"hour"';
export const STALL_CAP_INPUT = '"stall"';

/** How long the owner has to answer the time cap; ten minutes, no quiet-hours shift (architecture 7). */
const TIME_CAP_ANSWER_MS = 10 * 60 * 1000;

/** A value under such a key never reaches a row, a log or the voice context (architecture 12). */
const SECRET_KEY = /key|token|secret|password/i;

/**
 * One string of a tool input that is longer than this is cut in the texts that are records: the
 * verdict row and the resume recap. An approval row keeps the whole input (d-approval-1), so the
 * owner reads every character of what they approve; only those two texts are cut.
 */
const MAX_INPUT_CHARS = 240;

export type ApprovalEvent = Extract<TaskEvent, { type: "approval_request" }>;

/** One verdict event the gate inside the child reported (s-aud-1). */
export type VerdictEvent = Extract<TaskEvent, { type: "verdict" }>;

/** What `register` needs: the live handle whose parked promise the bridge must be able to deny. */
export type ApprovalContext = { handle: TaskHandle };

export type ApprovalBridgeOptions = {
  database: SqliteDatabase;
  /** Epoch milliseconds; a test pins the clock. */
  now(): number;
  /** `config.quietHours`: the clock starts when they end. */
  quiet: QuietHours;
  /** `config.caps.approvalMinutes`: the answer window after quiet hours. */
  approvalMinutes: number;
  /**
   * A question that ran out (s-ask-2): called with the row's id and task, so the caller cancels
   * the open question through its live handle's `choose`. Absent: the row expires and the task
   * runs on, with nothing cancelled.
   */
  onQuestionExpired?(requestId: string, taskId: string): void;
  /** The live executor handles: an expired cap releases the task's question through its handle (evo-p1-fix). */
  handles?: Map<string, TaskHandle>;
  /**
   * The language of the card's own line (s-sbx-2): the owner's own setting, as the Telegram lines
   * use it. Absent: the persisted language.
   */
  language?(): Lang;
  /** Optional workspace root so expired staging proposals clean up their temporary worktrees (k-proactive-1). */
  root?: string;
  /** One audit line on the stage channel: what happened to a grant (s-sbx-2). */
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

/** One request that ran out of time; the caller announces it (r-b). */
export type ExpiredRequest = { requestId: string; taskId: string; driverStops?: true };

/** The action an owner's "yes" approves: this tool call, in this task, at this revision. */
export type Action = { tool: string; input: unknown; taskId: string; taskRevision: number };

/** A key whose value the owner must never hear read back: a token, a password, a secret. */
const isSecret = (key: string) => SECRET_KEY.test(key);

/** JSON with every key in one order, so the same action always hashes to the same digest. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) => {
    if (inner === null || typeof inner !== "object" || Array.isArray(inner)) return inner;
    return Object.fromEntries(
      Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    );
  });

/** sha256 over the canonical action: the digest `ha_requests` keeps (architecture 8). */
export const actionDigest = (action: Action): string =>
  createHash("sha256").update(canonical(action)).digest("hex");

const redact = (value: unknown, limit = MAX_INPUT_CHARS): unknown => {
  if (typeof value === "string") return value.length > limit ? `${value.slice(0, limit)}…` : value;
  if (Array.isArray(value)) return value.map((inner) => redact(inner, limit));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [key, isSecret(key) ? "[redacted]" : redact(inner, limit)]),
  );
};

/**
 * What `input_redacted` holds: the tool input with secret values gone at every depth and strings
 * longer than `limit` cut. An approval row passes `Infinity`, so it keeps the whole command the
 * owner approves (d-approval-1); only the verdict row and the resume recap take the default cut.
 * It is meant to be read (the status page, a reviewer) and spoken, never replayed as the input
 * itself.
 */
export function redactInput(input: unknown, limit = MAX_INPUT_CHARS): string {
  return JSON.stringify(redact(input, limit)) ?? "null";
}

const spokenPrompt = (taskId: string, tool: string, input: string) =>
  `Task ${taskId} needs your approval for ${tool} with ${input}. Allow or deny?`;

/**
 * Pending requests the task has outgrown (an interrupt steer or a cancel): they are answered by
 * nobody, so an old "yes" must not reach them. The caller's transaction, shared with `tasks.ts`.
 */
export async function invalidateRequests(
  transaction: SqliteExecutor,
  taskId: string,
  belowRevision: number,
  at: number,
): Promise<void> {
  await transaction.run(
    "UPDATE ha_requests SET status = 'invalidated', answered_at = ? WHERE task = ? AND status = 'pending' AND task_revision < ?",
    at,
    taskId,
    belowRevision,
  );
}

export class Approvals {
  /** Only the tasks this process parked: a row from before a restart has no promise left to deny. */
  private readonly held = new Map<string, TaskHandle>();

  constructor(private readonly options: ApprovalBridgeOptions) {}

  /** Requests of unattended turns (routine, wake) are denied by policy; others park the task and return an ask. */
  async register(taskId: string, event: ApprovalEvent, ctx: ApprovalContext): Promise<string | undefined> {
    const at = this.options.now();
    // A write grant (s-sbx-2) asks its own question: the owner is told which path the task wants
    // to write, not which tool call it made.
    const grantPath = grantPathOfInput(event.input);
    const prompt = await this.options.database.transaction(async (transaction) => {
      const task = await transaction.get<{ revision: number; started_via: string; state: string }>(
        "SELECT revision, started_via, state FROM ha_tasks WHERE id = ?",
        taskId,
      );
      if (task === undefined) throw new Error(`unknown task ${taskId}`);
      // A parked question keeps its revision. Approval-only and time-cap rules stay independent (evo-0b).
      const busy = await transaction.get(
        "SELECT 1 FROM ha_requests WHERE task = ? AND kind = 'question' AND status = 'pending' LIMIT 1", taskId,
      ) !== undefined;
      const byPolicy = busy || (UNATTENDED as readonly string[]).includes(task.started_via);
      // A request that arrives after the owner's cancel answers nobody: the row dies invalidated,
      // the task keeps its `cancel_requested`, and the deny below never undoes the stop.
      const cancelled = task.state === "cancel_requested";
      // The owner answers the revision this request created, so the digest covers it too.
      const revision = busy ? task.revision : task.revision + 1;
      // The whole input, uncut: the owner approves what they can read, and Telegram splits a
      // long card into several messages instead of cutting it (d-approval-1).
      const input = redactInput(event.input, Infinity);
      const language = this.options.language?.() ?? config.language;
      // A host command asks its own question (s-host-2): the owner is told the command, the
      // directory and the reason, exactly as the check capped them — nothing is cut again here.
      const hostInput =
        event.tool === "host_exec"
          ? (event.input as { command: string; cwd: string; reason: string })
          : undefined;
      const spoken =
        hostInput !== undefined
          ? FIXED_LINES[language].hostExecAsk(taskId, hostInput.command, hostInput.cwd, hostInput.reason)
          : grantPath === undefined
            ? spokenPrompt(taskId, event.tool, input)
            : FIXED_LINES[language].writeGrantAsk(taskId, safePath(grantPath));
      await transaction.run(
        `INSERT INTO ha_requests
          (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt,
           status, expires_at, created_at, answered_at, answered_via)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        event.requestId,
        taskId,
        event.tool === "host_exec" ? "host_exec" : grantPath === undefined ? "approval" : "write_grant",
        revision,
        event.tool,
        input,
        actionDigest({ tool: event.tool, input: event.input, taskId, taskRevision: revision }),
        spoken,
        cancelled ? "invalidated" : byPolicy ? "denied" : "pending",
        expiryAt(at, this.options.approvalMinutes * 60_000, this.options.quiet),
        at,
        cancelled || byPolicy ? at : null,
        byPolicy ? "policy" : null,
      );
      if (!cancelled && !busy)
        await transaction.run(
          "UPDATE ha_tasks SET state = ?, revision = ? WHERE id = ?",
          byPolicy ? "running" : "waiting_user",
          revision,
          taskId,
        );
      return cancelled || byPolicy ? undefined : spoken;
    });
    emitAttentionChanged();
    if (prompt === undefined) {
      ctx.handle.answer(event.requestId, "deny");
      return;
    }
    this.held.set(taskId, ctx.handle);
    return prompt;
  }

  /**
   * One verdict the gate made on a tool call (s-aud-1): an `ha_verdicts` row, allow rows too,
   * which `ha_requests` never had, so the card rate is a count and not an estimate. The input is
   * redacted the way a request row's is; `class`, `model` and `ms` are the reviewer's (s-rev-1)
   * and stay NULL for a rule row. Only this task's driver writes its rows, so the read of the
   * next `seq` needs no transaction of its own.
   */
  async recordVerdict(taskId: string, event: VerdictEvent): Promise<void> {
    const at = this.options.now();
    const last = await this.options.database.get<{ seq: number | null }>(
      "SELECT MAX(seq) AS seq FROM ha_verdicts WHERE task = ?",
      taskId,
    );
    await this.options.database.run(
      `INSERT INTO ha_verdicts (task, seq, class, layer, verdict, tool, input_redacted, reason, model, ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      taskId,
      (last?.seq ?? 0) + 1,
      event.class ?? null,
      event.layer,
      event.verdict,
      event.tool,
      redactInput(event.input),
      event.reason,
      event.model ?? null,
      event.ms ?? null,
      at,
    );
  }

  /**
   * The per-task time cap: the hour is up, so the owner is asked whether the task continues. It is a
   * `ha_requests` row like an approval, so `answer` closes it, but its ten minutes start at the hour
   * and not after quiet hours: nothing waits to be asked, only to be answered. An unattended
   * turn's hour ends by policy instead: the row is born `denied` (`byPolicy: true`), so the
   * caller never asks.
   * s-prog-2: `silentMin` makes it the stall ask — the same row and flow, the prompt says the task
   * has been silent that long and asks whether to keep waiting.
   */
  async registerTimeCap(taskId: string, silentMin?: number): Promise<{ requestId: string; expiresAt: number; prompt: string; byPolicy: boolean }> {
    const at = this.options.now();
    const registered = await this.options.database.transaction(async (transaction) => {
      const task = await transaction.get<{ revision: number; started_via: string }>(
        "SELECT revision, started_via FROM ha_tasks WHERE id = ?",
        taskId,
      );
      if (task === undefined) throw new Error(`unknown task ${taskId}`);
      const unattended = (UNATTENDED as readonly string[]).includes(task.started_via);
      // The owner answers the revision this request creates, as for an approval.
      const revision = task.revision + 1;
      const requestId = `cap-${crypto.randomUUID()}`;
      const expiresAt = at + TIME_CAP_ANSWER_MS;
      const prompt =
        silentMin === undefined
          ? `Task ${taskId} has run for an hour. Continue for one more hour, or stop it?`
          : FIXED_LINES[this.options.language?.() ?? config.language].stallAsk(taskId, silentMin);
      const input = silentMin === undefined ? HOUR_CAP_INPUT : STALL_CAP_INPUT;
      await transaction.run(
        `INSERT INTO ha_requests
          (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt,
           status, expires_at, created_at, answered_at, answered_via)
         VALUES (?, ?, 'time_cap', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        requestId,
        taskId,
        revision,
        input,
        actionDigest({ tool: "time_cap", input, taskId, taskRevision: revision }),
        prompt,
        unattended ? "denied" : "pending",
        expiresAt,
        at,
        unattended ? at : null,
        unattended ? "policy" : null,
      );
      await transaction.run(
        "UPDATE ha_tasks SET state = ?, revision = ? WHERE id = ?",
        unattended ? "running" : "waiting_user",
        revision,
        taskId,
      );
      return { requestId, expiresAt, prompt, byPolicy: unattended };
    });
    emitAttentionChanged();
    return registered;
  }

  /**
   * Past their deadline: the row is `expired`. A question comes first (s-ask-2): the task goes
   * back to `running` — never `needs_attention` — and the open question is cancelled through
   * `choose(undefined)`, so the executor decides by itself; it is not returned, because nothing
   * here needs the owner. With a time cap still open the task stays `waiting_user`; an expired cap
   * takes the task's open question with it (evo-p1-fix). Every other kind parks the task in `needs_attention` and the parked
   * `canUseTool` is denied — but only for a task whose handle this process still holds.
   */
  async expireDue(now: number): Promise<ExpiredRequest[]> {
    const due = await this.options.database.transaction(async (transaction) => {
      // Retire cards left by a task that ended before evo-p2-fix, even before their deadline.
      const retired = await transaction.runCounted(
        `UPDATE ha_requests SET status = 'invalidated', answered_at = ?
          WHERE status = 'pending' AND kind = 'time_cap'
            AND EXISTS (SELECT 1 FROM ha_tasks WHERE id = ha_requests.task AND state IN (${TERMINAL_SQL}))`, now,
      );
      const expired = await transaction.all<{
        id: string;
        task: string;
        kind: string;
        input_redacted: string | null;
      }>(
        // Questions last: a cap that ran out in the same pass takes its question with it (evo-p1-fix).
        "SELECT id, task, kind, input_redacted FROM ha_requests WHERE status = 'pending' AND expires_at <= ? ORDER BY kind = 'question', rowid",
        now,
      );
      const approvals: (typeof expired[number] & { driverStops?: true })[] = [];
      const questions: { id: string; task: string }[] = [];
      const released: { task: string; ids: string[] }[] = [];
      for (const request of expired) {
        const open = await transaction.runCounted(
          "UPDATE ha_requests SET status = 'expired', answered_at = ? WHERE id = ? AND status = 'pending'",
          now,
          request.id,
        );
        if (open === 0) continue;
        if (request.kind === "question") {
          // With a cap still open the task goes on waiting for it (evo-p1-fix).
          await transaction.run(
            `UPDATE ha_tasks SET state = CASE WHEN EXISTS (
                SELECT 1 FROM ha_requests WHERE task = ha_tasks.id AND kind = 'time_cap' AND status = 'pending'
              ) THEN 'waiting_user' ELSE 'running' END, revision = revision + 1
              WHERE id = ? AND state = 'waiting_user'`,
            request.task,
          );
          questions.push(request);
          continue;
        }
        if (request.kind === "proposal") {
          await expireProposalInTx(transaction, request.id, request.task, now);
          approvals.push(request);
          continue;
        }
        await transaction.run(
          "UPDATE ha_tasks SET state = 'needs_attention', revision = revision + 1 WHERE id = ? AND state = 'waiting_user'",
          request.task,
        );
        if (request.kind === "time_cap") {
          released.push({ task: request.task, ids: await invalidateQuestions(transaction, request.task, now) });
          // A live driver interrupts the task and delivers its stop card.
          approvals.push({ ...request, ...(this.options.handles?.has(request.task) ? { driverStops: true } : {}) });
        } else approvals.push(request);
      }
      return { approvals, questions, released, retired };
    });
    if (due.approvals.length + due.questions.length + due.retired > 0) emitAttentionChanged();
    for (const { task, ids } of due.released) releaseQuestions(this.options.handles?.get(task), ids);
    for (const request of due.approvals) this.held.get(request.task)?.answer(request.id, "deny");
    // The open question is cancelled through the caller's seam, never denied as an approval.
    for (const request of due.questions) this.options.onQuestionExpired?.(request.id, request.task);
    // A grant that nobody answered is audited as expired: the path stays closed (s-sbx-2).
    for (const request of due.approvals) {
      if (request.kind === "time_cap") continue;
      const path = grantPathOf(request.input_redacted);
      if (path === undefined) continue;
      this.options.onStage?.(
        "write_grant",
        grantAuditFields({ task: request.task, path, outcome: "expired", via: GRANT_VIA_TIMEOUT }),
      );
    }
    const expiredProposals = due.approvals.filter((r) => r.kind === "proposal").map((r) => r.id);
    if (expiredProposals.length > 0 && this.options.root !== undefined) {
      await cleanupExpiredProposals(this.options.database, this.options.root, expiredProposals);
    }
    return due.approvals.map((request) => ({
      requestId: request.id, taskId: request.task, ...(request.driverStops ? { driverStops: true } : {}),
    }));
  }

  /** Retire the pending requests a cancel or an interrupt steer outgrew (docs/phase-1.md section 3). */
  async invalidate(taskId: string, belowRevision: number): Promise<void> {
    await this.options.database.transaction((transaction) =>
      invalidateRequests(transaction, taskId, belowRevision, this.options.now()),
    );
    emitAttentionChanged();
  }
}
