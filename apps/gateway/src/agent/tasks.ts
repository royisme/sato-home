// The task controller of m2-loop: `ha_tasks` is the durable task, `ha_task_events` holds one row
// per executor event, and the state machine of architecture section 10 is applied here. Callers:
// agent/tools.ts (`start_task`, `get_task_status`); m2-e supplies `launch` (background task,
// executor) and the `handles` registry that `steer`, `cancel` and `answer` reach through;
// m2-f adds `finish` (preview, one notification) and `artifact`. Several tasks run at once (k-cmd-1):
// a task started in a coordinator turn records the turn's conversation in `conv`, where its result
// returns, and the call's `command` row commits with the task row.
//
// This module also re-exports the task data model (task-model.ts) and the completion pair
// (task-completion.ts); the dependency tree is acyclic:
//   tasks.ts -> task-model.ts
//   tasks.ts -> task-completion.ts -> task-model.ts
//   tasks.ts -> task-commands.ts -> task-model.ts (steer, cancel, the command rows)

import { config } from "../config";
import { emitAttentionChanged } from "../channels/page/attention-events";
import { chainOf } from "../coordinator/chain";
import { append, taskJournalRow } from "../coordinator/journal";
import type { TaskEvent } from "../executor/types";
import type { Notification, TaskState } from "../types";
import { commandSummary } from "./approval-summary";
import { HOUR_CAP_INPUT, TIME_CAP_MS } from "./approvals";
import { grantDecision, grantPathOf } from "./grant-audit";
import { recordAnswer } from "./question-delivery";
import { applyGrantAnswer } from "./grant-answer";
import { cleanupStagingPath, prepareTaskStaging, settleProposal } from "./proposals";
import { invalidateQuestions, releaseQuestions } from "./cap-question";
import { cancelTask, journalIn, startFact, steerTask, type CommandRef, type Verb } from "./task-commands";
import { finishTask, notifyTask } from "./task-completion";
import {
  assertNotified,
  evidenceOf,
  FOCUSED_SQL,
  nextSeq,
  openToolCalls,
  progressOf,
  riskOf,
  stateAfter,
  taskDirectory,
  TERMINAL_STATES,
  type Rejection,
  type RequestRow,
  type ResultEvent,
  type SqliteTaskControllerOptions,
  type SteerResult,
  type TaskRow,
} from "./task-model";
import {
  type AnswerAudit,
  type PendingRequest,
  type StartApi,
  type StartParams,
  type StartResult,
  type TaskController,
  type TaskView,
} from "./tools";

export { TERMINAL_SQL, TERMINAL_STATES } from "./task-model";
export type { LaunchedTask, LaunchTask, SqliteTaskControllerOptions } from "./task-model";

export class SqliteTaskController implements TaskController {
  constructor(private readonly options: SqliteTaskControllerOptions) {}

  async start(params: StartParams, api?: StartApi): Promise<StartResult> {
    const refuse = async (refused: { refused: string }) => {
      if (params.command !== undefined) await this.journalCommand(params.command, "start", undefined, startFact(refused));
      return refused;
    };
    const directory = taskDirectory(this.options.root, params.cwd);
    if ("refused" in directory) return refuse(directory);

    if (this.options.health !== undefined) {
      // The refusal names the cause in plain words: the owner reads it in the normal reply
      // instead of waiting for a task that never starts (s-quiet-1).
      const cause = await this.options.health();
      if (cause !== undefined) return refuse({ refused: `the task cannot start: ${cause}` });
    }
    const createdAt = this.options.now();
    const executor = this.options.executor ?? config.executor.kind;
    // k-hop-1: a task keeps the count of the turn that started it — no +1 — to its end, so its end,
    // its failure and its findings wake a turn at the same count (a task ends a chain's turn, it
    // does not start one for the note the cap counts).
    const hop = params.command === undefined ? 0 : await chainOf(this.options.database, params.command.id);
    const existing = await this.options.database.get<TaskRow>(
      "SELECT * FROM ha_tasks WHERE request_key = ?", params.requestKey,
    );
    if (existing !== undefined) return { taskId: existing.id, state: existing.state };

    const taskId = crypto.randomUUID();
    const staged = params.isolated === true
      ? await prepareTaskStaging(this.options.root, directory.cwd, taskId, this.options.stagingLimits)
      : undefined;
    if (staged !== undefined && "refused" in staged) return refuse(staged);
    const runCwd = staged === undefined ? directory.cwd : staged.stagingDir;

    let decided: { start: StartResult } | { taskId: string; runCwd: string };
    try {
      decided = await this.options.database.transaction(
        async (transaction): Promise<{ start: StartResult } | { taskId: string; runCwd: string }> => {
          // One repeated delivery of the same call writes nothing and returns the same task (S1); the
          // state is the row's, so a replay after a restart reports what the task is doing now.
          const first = await transaction.get<TaskRow>(
            "SELECT * FROM ha_tasks WHERE request_key = ?", params.requestKey,
          );
          if (first !== undefined) return { start: { taskId: first.id, state: first.state } };

          await transaction.run(
            `INSERT INTO ha_tasks
              (id, project, request_key, objective, constraints, acceptance, state, revision,
               executor, started_via, worktree_path, last_evidence_text, last_evidence_at, created_at, title, conv, hop)
             VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            taskId, "", params.requestKey, params.objective,
            JSON.stringify(params.constraints), JSON.stringify(params.acceptance),
            executor, params.startedVia ?? "scheduler", staged === undefined ? null : runCwd,
            `started: ${params.title ?? params.objective}`, createdAt, createdAt, params.title ?? null,
            params.command?.conv ?? null, hop,
          );
          await transaction.run(
            "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, 1, 'created', ?, ?)",
            taskId,
            JSON.stringify({
              cwd: runCwd,
              ...(staged === undefined ? {} : { targetDir: directory.cwd, isolated: true, skipped: staged.skipped }),
              objective: params.objective,
            }),
            createdAt,
          );
          await journalIn(transaction, params.command, "start", taskId, startFact({ taskId, state: "queued" }, params.title), createdAt);
          return { taskId, runCwd };
        },
      );
    } catch (error) {
      if (staged !== undefined) cleanupStagingPath(this.options.root, staged.stagingDir, directory.cwd);
      throw error;
    }
    if ("start" in decided) {
      if (staged !== undefined) cleanupStagingPath(this.options.root, staged.stagingDir, directory.cwd);
      return decided.start;
    }

    // The row is committed before the launch, so a crash between the two leaves a task that recovery
    // finds (docs/phase-1.md section 3).
    await this.options.database.run(
      "UPDATE ha_tasks SET state = 'starting', revision = revision + 1 WHERE id = ?",
      decided.taskId,
    );
    // A launch that throws has already failed the row (run-task.ts, i29): the refusal says why
    // instead of the error escaping and the voice side hearing nothing.
    try {
      await this.options.launch(
        {
          taskId: decided.taskId,
          cwd: decided.runCwd,
          objective: params.objective,
          constraints: params.constraints,
          acceptance: params.acceptance,
          ...(params.model === undefined ? {} : { model: params.model }),
        },
        api,
      );
    } catch (error) {
      return {
        refused: `launch failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const row = await this.options.database.get<TaskRow>("SELECT * FROM ha_tasks WHERE id = ?", decided.taskId);
    // The launch is the executor's first moment; its init event may already have moved the task on.
    return { taskId: decided.taskId, state: row?.state ?? "starting" };
  }

  async view(taskId?: string): Promise<TaskView | undefined> {
    const row = await this.options.database.get<TaskRow>(
      taskId === undefined ? FOCUSED_SQL : "SELECT * FROM ha_tasks WHERE id = ?",
      ...(taskId === undefined ? [] : [taskId]),
    );
    if (row === undefined) return undefined;
    // The question the task waits on: the owner answers this id, this revision and this digest.
    const request = await this.options.database.get<{ id: string; action_digest: string }>(
      `SELECT id, action_digest FROM ha_requests WHERE task = ? AND status = 'pending'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      row.id,
    );
    return {
      taskId: row.id,
      projectId: row.project,
      state: row.state,
      // No finer phase exists yet: the state is the phase until m2-e reports one.
      phase: row.state,
      revision: row.revision,
      latestEvidence: row.last_evidence_text ?? "",
      latestEvidenceAt: row.last_evidence_at ?? 0,
      createdAt: row.created_at,
      objective: row.objective,
      executor: row.executor,
      // The card's data (s-prog-7): the row plus the live record of the same instant.
      progress: progressOf(row, this.options.handles?.get(row.id)?.live, this.options.now()),
      ...(request === undefined ? {} : { requestId: request.id, digest: request.action_digest }),
    };
  }

  /** The approvals waiting for the owner, as the page's status view shows them. */
  async requests(): Promise<PendingRequest[]> {
    const rows = await this.options.database.all<{
      id: string;
      task: string;
      spoken_prompt: string;
      task_revision: number;
      action_digest: string;
      expires_at: number;
      kind: "approval" | "time_cap" | "write_grant" | "host_exec" | "question" | "proposal";
      tool: string | null;
      input_redacted: string | null;
      worktree_path: string | null;
      project: string;
    }>(
      `SELECT r.id, r.task, r.spoken_prompt, r.task_revision, r.action_digest, r.expires_at, r.kind,
              r.tool, r.input_redacted, t.worktree_path, t.project
         FROM ha_requests r JOIN ha_tasks t ON t.id = r.task
        WHERE r.status = 'pending' AND r.kind <> 'question'
        ORDER BY r.created_at, r.rowid`,
    );
    return rows.map((row) => ({
      requestId: row.id,
      taskId: row.task,
      kind: row.kind,
      prompt: row.spoken_prompt,
      summary: commandSummary(row.kind, row.tool, row.input_redacted),
      revision: row.task_revision,
      digest: row.action_digest,
      deadlineAt: row.expires_at,
      risk: riskOf(row, this.options.root),
    }));
  }

  /** The loop's scheduler, wired once it exists: `notify` is the only producer of announcements. */
  announceThrough(announce: (notification: Notification) => void | Promise<void>): void {
    this.options.announce = announce;
  }

  /**
   * Say one notification that no task produced: a fired reminder (p-e) is announced and contacted
   * through the very hook `notify` reaches, so the delivery rules stay in one place.
   */
  async announce(notification: Notification): Promise<void> {
    await this.options.announce?.(notification);
  }

  /** Persist one executor event and apply it: evidence, the in-flight tool, the state, the revision. */
  async record(taskId: string, event: TaskEvent, capRequestId?: string): Promise<"cap_stopped" | void> {
    const at = this.options.now();
    let attentionChanged = false;
    const outcome = await this.options.database.transaction(async (transaction) => {
      const row = await transaction.get<TaskRow>("SELECT * FROM ha_tasks WHERE id = ?", taskId);
      if (row === undefined) throw new Error(`unknown task ${taskId}`);
      // A committed stop wins over a result racing the cap poller or the owner's denial.
      if (event.type === "result" && capRequestId !== undefined && row.state !== "cancel_requested" &&
        !TERMINAL_STATES.includes(row.state) && await transaction.get(
          "SELECT 1 FROM ha_requests WHERE id = ? AND task = ? AND kind = 'time_cap' AND status IN ('denied', 'expired')",
          capRequestId, taskId,
        )) return "cap_stopped" as const;
      // The state this event arrives on already promised its owner a notification (s-silent-1).
      await assertNotified(transaction, taskId, row.state);
      const seq = await nextSeq(transaction, taskId);
      // Late: after a terminal state, or after a cancel was requested. A cancelling task still takes
      // the executor's final result, which confirms the cancel; nothing else about it changes.
      const late = TERMINAL_STATES.includes(row.state) || row.state === "cancel_requested";
      await transaction.run(
        "INSERT INTO ha_task_events (task, seq, kind, payload, late, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        taskId,
        seq,
        event.type,
        JSON.stringify(event),
        late ? 1 : 0,
        at,
      );
      const state = stateAfter(row.state, event);
      // The coordinator's journal (k-coord-1): the event's row, in this transaction.
      const moved = state !== undefined && state !== row.state && !TERMINAL_STATES.includes(row.state) ? state : undefined;
      const journalRow = taskJournalRow(taskId, at, event, moved);
      if (journalRow !== undefined) await append(transaction, journalRow);
      // Nothing after the end of a task changes it.
      if (TERMINAL_STATES.includes(row.state)) return;
      if (state !== undefined && TERMINAL_STATES.includes(state)) {
        attentionChanged = await transaction.runCounted(
          `UPDATE ha_requests SET status = 'invalidated', answered_at = ?
            WHERE task = ? AND kind = 'time_cap' AND status = 'pending'`, at, taskId,
        ) > 0;
      }
      // A cancelling task takes only the executor's final result, which confirms the cancel.
      if (late) {
        if (state === undefined) return;
        await transaction.run(
          "UPDATE ha_tasks SET state = ?, revision = revision + 1 WHERE id = ?",
          state,
          taskId,
        );
        return;
      }
      let inFlight = row.in_flight_tool_seq;
      if (event.type === "init") inFlight = null;
      // Keep the earliest open sequence so normal results need only scan the outstanding batch.
      if (event.type === "tool_use") inFlight ??= seq;
      if (event.type === "tool_result") {
        const { open, closed } = await openToolCalls(transaction, taskId, inFlight ?? undefined);
        inFlight = open[0]?.seq ?? null;
        if (closed) attentionChanged = await recordAnswer(transaction, taskId, event.toolUseId, closed.seq);
      }
      await transaction.run(
        `UPDATE ha_tasks
           SET state = ?, revision = revision + ?, session_id = ?, in_flight_tool_seq = ?,
               last_evidence_text = ?, last_evidence_at = ?
         WHERE id = ?`,
        state ?? row.state,
        state === undefined ? 0 : 1,
        event.type === "init" ? event.sessionId : row.session_id,
        // A tool_use without its tool_result is what a restart cannot safely resume (m3-recovery).
        inFlight,
        evidenceOf(event),
        at,
        taskId,
      );
    });
    if (attentionChanged) emitAttentionChanged();
    return outcome;
  }

  /** Hand the owner's instruction to the executor (`task-commands.ts`). */
  steer(
    taskId: string,
    text: string,
    mode: "append" | "interrupt",
    expectedRevision: number,
    requestKey?: string,
    command?: CommandRef,
  ): Promise<SteerResult> {
    return steerTask(this.options, taskId, text, mode, expectedRevision, requestKey, command);
  }

  /** Ask the executor to stop (`task-commands.ts`). */
  cancel(
    taskId: string,
    reason: string,
    expectedRevision?: number,
    command?: CommandRef,
  ): Promise<"cancel_requested" | "cancelled" | { refused: string }> {
    return cancelTask(this.options, taskId, reason, expectedRevision, command);
  }

  /** The `command` row of a call that changed nothing (k-cmd-1), in a transaction of its own. */
  async journalCommand(command: CommandRef, verb: Verb, task: string | undefined, fact: string): Promise<void> {
    await this.options.database.transaction((transaction) => journalIn(transaction, command, verb, task, fact, this.options.now()));
  }

  /**
   * The owner's "yes" or "no" for one pending request. It approves that exact revision or nothing;
   * an expired, retired or out-of-date request is rejected with the reason (architecture 8).
   *
   * A write grant (s-sbx-2) is answered like every other request, but it is recorded as one: a
   * denial ends in `needs_attention`, and a grant the host refuses at the owner boundary is
   * `refused` in the row, never `approved`.
   */
  async answer(
    requestId: string,
    decision: "allow" | "deny",
    expectedRevision: number,
    expectedDigest: string,
    audit: AnswerAudit,
  ): Promise<"approved" | "denied" | "refused" | { rejected: Rejection }> {
    const at = this.options.now();
    const decided = await this.options.database.transaction(
      async (transaction): Promise<
        { status: "approved" | "denied"; taskId: string; kind: string; grant: string | undefined; released: string[] } | { rejected: Rejection }
      > => {
        const request = await transaction.get<RequestRow>("SELECT * FROM ha_requests WHERE id = ?", requestId);
        if (request === undefined) {
          // Several questions are pending and this id names none of them: the owner must pick one.
          const pending = await transaction.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM ha_requests WHERE status = 'pending' AND kind <> 'question' AND expires_at > ?",
            at,
          );
          return { rejected: (pending?.count ?? 0) > 1 ? "ambiguous" : "unknown" };
        }
        // A question is answered by its own buttons, never by an allow or a deny (s-ask-2).
        if (request.kind === "question") return { rejected: "stale" };
        if (request.status === "expired" || (request.status === "pending" && request.expires_at <= at))
          return { rejected: "expired" };
        if (request.status !== "pending") return { rejected: "stale" };
        // The action the owner was shown: a different digest is not what they said yes to
        // (architecture 8, i42: the digest is mandatory, so every answer names one).
        if (request.action_digest !== expectedDigest) return { rejected: "stale" };
        const task = await transaction.get<{ state: TaskState }>(
          "SELECT state FROM ha_tasks WHERE id = ?",
          request.task,
        );
        if (task === undefined || task.state !== "waiting_user" || request.task_revision !== expectedRevision)
          return { rejected: "stale" };
        const status = decision === "allow" ? "approved" : "denied";
        // The path this request names, when it is a write grant (s-sbx-2).
        const cap = request.kind === "time_cap";
        const grant = cap ? undefined : grantPathOf(request.input_redacted);
        const extendHour = status === "approved" && cap && request.input_redacted === HOUR_CAP_INPUT;
        // A denied grant ends in needs_attention, like an expiry and a night without an answer.
        // A time cap meets the question the executor is still parked on (evo-p1-fix): allowed, the
        // task keeps waiting for that answer; denied, the question goes with the task.
        const released = cap && decision === "deny" ? await invalidateQuestions(transaction, request.task, at) : [];
        const asking = cap && decision === "allow" && await transaction.get(
          "SELECT 1 FROM ha_requests WHERE task = ? AND kind = 'question' AND status = 'pending' LIMIT 1", request.task,
        ) !== undefined;
        const state = grant !== undefined ? grantDecision(decision, undefined).state : asking ? "waiting_user" : "running";
        await transaction.run(
          "UPDATE ha_requests SET status = ?, answered_at = ?, answered_via = ?, heard_text = ? WHERE id = ?",
          status,
          at,
          audit.via,
          audit.heardText ?? null,
          requestId,
        );
        await transaction.run(
          `UPDATE ha_tasks
             SET state = ?, revision = revision + 1, last_evidence_text = ?, last_evidence_at = ?,
                 timeout_at = CASE WHEN ? THEN COALESCE(timeout_at, ?) + ? ELSE timeout_at END
           WHERE id = ?`,
          state,
          `approval ${status}: ${request.tool ?? request.kind}`,
          at,
          extendHour ? 1 : 0,
          request.created_at,
          TIME_CAP_MS,
          request.task,
        );
        return { status, taskId: request.task, kind: request.kind, grant, released };
      },
    );
    if ("rejected" in decided) return decided;
    emitAttentionChanged();
    if (decided.kind === "proposal") {
      return settleProposal(
        {
          database: this.options.database,
          root: this.options.root,
          notifier: this.options.notifier,
          announce: (row) => this.options.announce?.(row),
          now: () => this.options.now(),
        },
        requestId,
        decision,
      );
    }
    releaseQuestions(this.options.handles?.get(decided.taskId), decided.released);
    const answered = this.options.handles?.get(decided.taskId)?.answer(requestId, decision);
    if (decided.grant === undefined) return decided.status;
    // The grant's own record: the row, the task's state and the audit line.
    return applyGrantAnswer(
      this.options.database,
      { id: requestId, task: decided.taskId, path: decided.grant },
      decision,
      answered ?? undefined,
      audit.via,
      this.options.onStage,
    );
  }

  /** Delegates to `notifyTask` (task-completion.ts): the durable row, then one announcement. */
  async notify(
    taskId: string,
    kind: Notification["kind"],
    text: string,
    requestId?: string,
  ): Promise<Notification | undefined> {
    return notifyTask(this.options, taskId, kind, text, requestId);
  }

  /** Delegates to `finishTask` (task-completion.ts): no host check (s-done-2), the preview, one
   * notification; a late result creates nothing. */
  async finish(taskId: string, result: ResultEvent): Promise<void> {
    await finishTask(this.options, taskId, result);
  }

  /** The preview or diff a task registered; an id another task owns is unknown here. */
  async artifact(taskId: string, artifactId: string): Promise<{ url: string } | { rejected: string }> {
    const row = await this.options.database.get<{ url: string }>(
      "SELECT url FROM ha_artifacts WHERE task = ? AND id = ?",
      taskId,
      artifactId,
    );
    return row === undefined ? { rejected: "unknown" } : { url: row.url };
  }
}
