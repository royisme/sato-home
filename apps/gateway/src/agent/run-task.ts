// The task driver of m2-e, split from its Pi Durable wrapper (agent/exec-task.ts, s-guard-1):
// `driveTask` is plain async code against `ha_*` — one executor session per task — that a test
// scripts through fake executor events.
//
// Facts the shape follows (probes/durable/FINDINGS.md): a phase reruns from its top after a kill and
// `resume()`, so the first step reads the row instead of starting a second executor; `runtime.commit()`
// is the only way a phase records progress; a task's own progress lives in `ha_*`, written by the
// controller, so the phase commits nothing but its own terminal outcome.

import { execFileSync } from "node:child_process";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { ExecutorKind } from "../executor";
import type { StartTaskParams, TaskEvent, TaskHandle } from "../executor/types";
import { config } from "../config";
import { emitAttentionChanged } from "../channels/page/attention-events";
import { invalidateQuestions, releaseQuestions } from "./cap-question";
import { pauseActiveClock, readActiveMs, resetActiveClock, syncActiveClock } from "./active-clock";
import type { OpenCap } from "./question-delivery";
import type { TaskState } from "../types";
import type { Lang } from "../voice/host-lines";
import { STALL_CAP_INPUT, TIME_CAP_MS, type Approvals } from "./approvals";
import type { Questions } from "./questions";
import { probedTools, STALL_RESULT_TEXT, stallWatchdog } from "./stall";
import { inspectPendingTool } from "../executor/stall-probe";
import { readStreamEvents } from "../executor/stream-items";
import { stopCard } from "./stop-card";
import { claimOwnerWords, forgetOwnerWords } from "../executor/owner-words";
import { createTaskRound } from "./task-round";
import type { CommandRunner } from "./checks";
import type { SqliteTaskController } from "./tasks";
import type { HostActions } from "./tools";

export { TIME_CAP_MS } from "./approvals";
/** How often the event stream is interrupted to look at the cap row. */
const CAP_POLL_MS = 3_000;
/** How long a task waits before its one retry, when the executor never started (s-quiet-1). */
const START_RETRY_MS = 30 * 1000;

export type RunTaskDeps = {
  database: SqliteDatabase;
  controller: SqliteTaskController;
  approvals: Approvals;
  /** The question bridge (s-ask-2): a `question` event parks the task and sends its card. */
  questions: Questions;
  /** Web and feature calls use the same gateway actions as the old conversation (k-ctltools-1). */
  host?: Pick<HostActions, "webSearch" | "webFetch" | "runFeature">;
  /** The controller's registry: `steer`, `cancel` and `answer` reach the executor through it. */
  handles: Map<string, TaskHandle>;
  /**
   * `executor/index.ts`: the backend the row names drives the task. Injectable so a test scripts the
   * events and no child is spawned.
   */
  startExecutor(kind: ExecutorKind, params: StartTaskParams): TaskHandle;
  /** Epoch milliseconds; a test pins the clock it advances. */
  now(): number;
  /** Paces the cap check; injectable so a test decides when the hour is up. */
  sleep(ms: number): Promise<void>;
  /**
   * The model a task starts (and resumes) with, by task id (`ModelChoice.modelFor`): its own
   * `start_task` model, else the process's default task model. Absent: the executor's own default.
   */
  executorModel?(taskId: string): string | undefined;
  /** A pid's start time as `ps` prints it, so recovery can tell it from a recycled pid. */
  processStart?(pid: number): string | undefined;
  /** The agent's home (`config.workspace.root`): the allow boundary of every task's scope. */
  root: string;
  /** The host check runner and repository probe; tests inject both without spawning commands. */
  run?: CommandRunner;
  isRepository?: (directory: string) => boolean;
  /**
   * The language of the fixed lines the owner hears (s-sbx-2). Absent: the persisted language.
   */
  language?(): Lang;
  /**
   * One audit line on the stage channel (s-sbx-2): what happened to a write grant, with the task,
   * the path and how the decision was reached.
   */
  onStage?(stage: string, fields?: Record<string, unknown>): void;
  /**
   * The shared skill library (agent/skill-loop.ts) and the loop that reviews a long task's work in
   * it. Both or neither: a task gets the library only where the review round may follow it.
   */
  skillRoot?: string;
  /** The agent's features directory (agent/features.ts); handed to every task like `skillRoot`. */
  featuresRoot?: string;
  sharedKeyNames?: string[];
  skillLoop?: { afterTask(taskId: string): Promise<void> };
};

export type TaskRow = {
  objective: string;
  /** Set by a resume, whose `objective` is the recap: the task's own words (`StartTaskParams`). */
  originalObjective?: string;
  constraints: string;
  acceptance: string;
  /** `createLaunch` stores it before the row is `starting`, so it is always there. */
  worktree_path: string;
  /** The backend this task was created with; a resume uses it, not today's config (x-a). */
  executor: ExecutorKind;
  session_id: string | null;
  conv: string | null;
};

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const listOf = (json: string): string[] => JSON.parse(json) as string[];

/** `ps -o lstart=`: the same pid twice gives the same text, a recycled pid gives another. */
export const processStartOf = (pid: number): string | undefined => {
  try {
    const started = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return started === "" ? undefined : started;
  } catch {
    // `ps` fails for a pid that is already gone: it names no start time, which `recoverTasks` reads
    // as "not the executor we stored".
    return undefined;
  }
};

/**
 * The one home of s-silent-1's rule: every bad outcome of a task notifies the owner. Two shapes:
 * `ended` — the task is over, so its failed result is recorded and finished exactly as the
 * executor's own result is, and `finish` says the one notification; `attention` — the task is
 * parked in `needs_attention` with its session kept for the owner's decision, so the row is the
 * caller's to write and the notification is said here, in the time cap's own words.
 */
export const reportBadOutcome = async (
  deps: Pick<RunTaskDeps, "controller">,
  taskId: string,
  outcome: { ended: string; capRequestId?: string; lookAtCap?(): Promise<boolean> } | { attention: string },
): Promise<void> => {
  if ("ended" in outcome) {
    const result = { type: "result" as const, ok: false, text: outcome.ended, costUsd: 0 };
    const recorded = outcome.capRequestId === undefined
      ? await deps.controller.record(taskId, result)
      : await deps.controller.record(taskId, result, outcome.capRequestId);
    if (recorded === "cap_stopped") {
      if (await outcome.lookAtCap?.()) return;
      await deps.controller.record(taskId, result);
    }
    await deps.controller.finish(taskId, result);
    return;
  }
  await deps.controller.notify(taskId, "failed", `Task ${taskId} needs your attention: ${outcome.attention}.`);
};

/**
 * Run one task's executor session to its end, persisting every event through the controller. Returns
 * when the task is over (or handed to recovery / the owner); the handle is always removed and the
 * child cancelled, while the stored session id remains available for a later resume.
 */
export async function driveTask(deps: RunTaskDeps, taskId: string): Promise<void> {
  const row = await deps.database.get<TaskRow>(
    `SELECT objective, constraints, acceptance, worktree_path, executor, session_id, conv
       FROM ha_tasks WHERE id = ?`,
    taskId,
  );
  if (row === undefined) throw new Error(`unknown task ${taskId}`);

  // A phase reruns from its top after a kill. A stored session or a set `timeout_at` means an
  // earlier `driveTask` already started an executor for this row, so this run starts no second one
  // and writes nothing: after a kill, recovery owns that row — it resumes a stored session and
  // fails a `starting` row with no session (`recover.ts`) — and a write here raced that pass and
  // moved a parked or cancelled task (d-rerunpark-1). The claim is the `timeout_at` write itself,
  // made conditional, so only the first `driveTask` for a row ever starts one.
  if (row.session_id !== null) return;

  const timeoutAt = deps.now() + TIME_CAP_MS;
  const claimed = await deps.database.runCounted(
    "UPDATE ha_tasks SET timeout_at = ? WHERE id = ? AND session_id IS NULL AND timeout_at IS NULL",
    timeoutAt,
    taskId,
  );
  if (claimed === 0) return;
  await driveSession(deps, taskId, row, undefined, timeoutAt);
}

/**
 * One executor session for one task: spawn it (or resume the stored one), register the handle and
 * persist its events until a result ends the task. The shared half of a start (`driveTask`) and a
 * restart's resume (`recoverTasks`).
 *
 * A task whose executor never started is tried once more, 30 s later, and only the second
 * failure reaches the owner (s-quiet-1).
 */
export async function driveSession(
  deps: RunTaskDeps,
  taskId: string,
  row: TaskRow,
  resumeSessionId: string | undefined,
  capAt: number,
  openCap?: OpenCap,
): Promise<void> {
  try {
    for (let attempt = 0; ; attempt += 1) {
      const outcome = await runExecutor(deps, taskId, row, resumeSessionId, capAt, openCap);
      if (outcome.kind === "ended") {
        // The task is over and its row is final: a failure here is a stage line, never the task's.
        await deps.skillLoop?.afterTask(taskId).catch((error) => {
          deps.onStage?.("skill_loop_failed", { task: taskId, message: messageOf(error) });
        });
        return;
      }
      // A resume that cannot start waits for the owner, as it did before (s-night-1).
      if (resumeSessionId !== undefined) return;
      if (attempt > 0) {
        // The second failure: the owner is told, in the ordinary way (s-silent-1's one home).
        await reportBadOutcome(deps, taskId, { ended: outcome.text });
        return;
      }
      await deps.sleep(START_RETRY_MS);
    }
  } finally {
    // The task's own owner words (s-aud-2) go with the driving spell: a resume claims the words
    // spoken since, so no task ever holds another task's.
    forgetOwnerWords(taskId);
  }
}

/** What one executor session ended with: the task is over, or the executor never started. */
type SessionOutcome = { kind: "ended" } | { kind: "not_started"; text: string };

/** One executor session, from the spawn to the result that ends the task. */
async function runExecutor(
  deps: RunTaskDeps,
  taskId: string,
  row: TaskRow,
  resumeSessionId: string | undefined,
  capAt: number,
  openCap?: OpenCap,
): Promise<SessionOutcome> {
  let timeoutAt = capAt;
  const processStart = deps.processStart ?? processStartOf;
  claimOwnerWords(taskId, row.conv);

  // The row's own kind, never `config.executor.kind`: a task keeps the backend it started with.
  // The model the task runs on: a subscription model is priced at 0 (s-tg-15).
  let model: string | undefined;
  let handle: TaskHandle;
  try {
    model = deps.executorModel?.(taskId);
    handle = deps.startExecutor(row.executor, {
      cwd: row.worktree_path,
      root: deps.root,
      taskId,
      ...(model === undefined ? {} : { model }),
      objective: row.objective,
      ...(row.originalObjective === undefined ? {} : { originalObjective: row.originalObjective }),
      constraints: listOf(row.constraints),
      acceptance: listOf(row.acceptance),
      env: process.env,
      ...(deps.skillRoot === undefined ? {} : { skillRoot: deps.skillRoot }),
      ...(deps.featuresRoot === undefined ? {} : { featuresRoot: deps.featuresRoot }),
      ...(deps.sharedKeyNames === undefined ? {} : { sharedKeyNames: deps.sharedKeyNames }),
      home: process.env.HOME ?? "",
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
      onSpawn: (pid, pgid) => {
        // Sync by contract; the write queues behind the ones already made on this database.
        void deps.database.run(
          "UPDATE ha_tasks SET executor_pid = ?, executor_pgid = ?, executor_pid_start = ? WHERE id = ?",
          pid,
          pgid,
          processStart(pid) ?? null,
          taskId,
        );
      },
    });
  } catch (error) {
    // Keep a failed resume available through recovery, with the error as the owner's evidence.
    if (resumeSessionId !== undefined) {
      await deps.database.run(
        `UPDATE ha_tasks
           SET state = 'needs_attention', revision = revision + 1,
               last_evidence_text = ?, last_evidence_at = ?,
               executor_pid = NULL, executor_pgid = NULL, executor_pid_start = NULL
         WHERE id = ?`,
        messageOf(error).slice(0, 200),
        deps.now(),
        taskId,
      );
      // The park itself is said: nothing else will tell the owner (s-silent-1).
      await reportBadOutcome(deps, taskId, { attention: messageOf(error) });
      return { kind: "ended" };
    }
    // The executor never started: the task is tried once more before the owner hears of it
    // (s-quiet-1). An unbuilt or unknown kind ends the same way, one try later.
    return { kind: "not_started", text: messageOf(error) };
  }
  // Registered before the first await on the events: an owner's answer or cancel may arrive at once.
  deps.handles.set(taskId, handle);

  const events = handle.events[Symbol.asyncIterator]();
  // One pending read and one pending sleep are shared across iterations: neither is restarted, so no
  // event is lost between two races and no timer is left behind per event.
  let next: Promise<IteratorResult<TaskEvent>> | undefined;
  let tick: Promise<"tick"> | undefined;
  /** The time-cap request this run is polling: the owner answers it, or it runs out. */
  let cap = openCap;
  /** s-stall-1: asks the owner when the executor went silent (s-prog-2); the answer is the cap's. */
  const watchdog = stallWatchdog(deps.now);
  /** k-execstream-1: the newest call the event log shows open, and for how long (K10); read only, never an answer. */
  const pendingTool = async () => inspectPendingTool(await readStreamEvents(deps.database, taskId), deps.now(), 0);

  /** One look at the cap: ask, extend, cancel, or interrupt. True when the session is left for later. */
  const lookAtCap = async (): Promise<boolean> => {
    // k-taskcap-1: the active clock follows the state first, at every tick and every state write.
    const now = deps.now();
    const task = await deps.database.get<{ state: TaskState; timeout_at: number | null }>(
      "SELECT state, timeout_at FROM ha_tasks WHERE id = ?",
      taskId,
    );
    await syncActiveClock(deps.database, taskId, task?.state, now);
    if (cap === undefined) {
      // Only running time uses the task's hour: a wait for the owner's approval or answer adds nothing to the
      // clock. A task that used its hour running and parks before a tick saw it is still asked, at the park.
      if (task?.state !== "running" && task?.state !== "waiting_user") return false;
      timeoutAt = task.timeout_at ?? timeoutAt;
      if (now < timeoutAt || (await readActiveMs(deps.database, taskId, now)) < TIME_CAP_MS) return false;
      const asked = await deps.approvals.registerTimeCap(taskId);
      if (asked.byPolicy) {
        // A routine's hour ends by policy, never as a night ask: the ordinary failed end (s-silent-1),
        // and the finally below cancels the child and drops the handle (s-park-1).
        await reportBadOutcome(deps, taskId, { ended: "the routine ran past its hour" });
        return true;
      }
      cap = { requestId: asked.requestId, expiresAt: asked.expiresAt };
      // The cap's own question parks the task: the owner's answer time is not running time.
      await pauseActiveClock(deps.database, taskId, now);
      await deps.controller.notify(taskId, "approval_needed", asked.prompt, asked.requestId);
      return false;
    }

    const { requestId, expiresAt } = cap;
    const decision = await deps.database.transaction(async (transaction) => {
      const request = await transaction.get<{
        status: string; input_redacted: string | null; timeout_at: number | null; state: TaskState;
      }>(`SELECT r.status, r.input_redacted, t.timeout_at, t.state
            FROM ha_requests r JOIN ha_tasks t ON t.id = r.task WHERE r.id = ?`, requestId);
      if (!request) return { kind: "closed" } as const;
      const stalled = request.input_redacted === STALL_CAP_INPUT;
      if (request.status === "approved")
        return { kind: "approved", stalled, timeoutAt: request.timeout_at, running: request.state === "running" } as const;
      if (request.state !== "waiting_user" && request.state !== "running" && request.state !== "needs_attention")
        return { kind: "closed" } as const;
      const at = deps.now();
      if (request.status === "pending" && expiresAt > at) return { kind: "pending" } as const;
      if (request.status !== "pending" && request.status !== "denied" && request.status !== "expired")
        return { kind: "closed" } as const;
      // A completion, approval or cancel can win this transaction. The poller may already have
      // parked and cleared the question, leaving just the driver's interrupt and stop card.
      let released: string[] = [];
      if (request.status === "pending") {
        await transaction.run("UPDATE ha_requests SET status = 'expired', answered_at = ? WHERE id = ?", at, requestId);
        released = await invalidateQuestions(transaction, taskId, at);
      }
      if (request.state !== "needs_attention") await transaction.run(
        "UPDATE ha_tasks SET state = 'needs_attention', revision = revision + 1 WHERE id = ?", taskId,
      );
      const changed = request.status === "pending" || request.state !== "needs_attention";
      return { kind: "stopped", stalled, changed, released } as const;
    });
    if (decision.kind === "pending") return false;
    cap = undefined;
    if (decision.kind === "approved") {
      timeoutAt = decision.timeoutAt ?? timeoutAt;
      if (decision.stalled) watchdog.progress();
      // The owner's allow buys one more hour of running time (k-taskcap-1).
      else await resetActiveClock(deps.database, taskId, deps.now(), decision.running);
    }
    if (decision.kind !== "stopped") return false;
    if (decision.changed) emitAttentionChanged();
    releaseQuestions(handle, decision.released);
    // The tool calls running now are the "stopped command" of the card (s-prog-3); the interrupt
    // and the cancel clear them. The session stays available for the owner's resume.
    // An executor with no live record (Claude Code) names the call its event log shows open (k-execstream-1).
    const running = handle.live === undefined ? probedTools(await pendingTool()) : handle.live.tools.map((tool) => ({ ...tool }));
    await handle.steer("", "interrupt");
    await deps.controller.notify(taskId, "failed", await stopCard(deps, taskId, decision.stalled ? "stall" : "cap", running));
    return true;
  };

  const runRound = createTaskRound(deps, {
    taskId, handle, model: row.executor === "pi" ? model ?? config.models.executor : row.executor,
    progress: watchdog.progress, lookAtCap, capRequestId: () => cap?.requestId,
  });

  try {
    while (true) {
      const raced = await Promise.race([
        (next ??= events.next()).then((result) => ({ result })),
        (tick ??= deps.sleep(CAP_POLL_MS).then(() => "tick" as const)),
      ]);
      if (raced === "tick") {
        tick = undefined;
        if (await lookAtCap()) return { kind: "ended" };
        // The stall clock (s-stall-1), only on ticks the cap did not own: a cap the owner is
        // answering, or just answered, is the cap's business, and its `waiting_user` spell already
        // reset this clock. A silent executor is interrupted long before the hour.
        const task = await deps.database.get<{ state: TaskState }>(
          "SELECT state FROM ha_tasks WHERE id = ?",
          taskId,
        );
        const stall = watchdog.check(task?.state === "running", handle.live);
        if (stall.kind === "ask") {
          // The silence names the call that went quiet, when one is open (k-execstream-1, K10); names and numbers only.
          const open = await pendingTool();
          deps.onStage?.("task_stall", { task: taskId, silentMs: stall.silentMs,
            ...(open === undefined ? {} : { tool: open.tool, toolUseId: open.toolUseId, toolOpenMs: open.elapsedMs }) });
          // Ask first, then stop (s-prog-2): the time cap's own flow and card. A routine is never
          // asked: it ends by policy; the finally below cancels the child (i36).
          const asked = await deps.approvals.registerTimeCap(taskId, Math.round(stall.silentMs / 60_000));
          if (asked.byPolicy) {
            await reportBadOutcome(deps, taskId, { ended: STALL_RESULT_TEXT });
            return { kind: "ended" };
          }
          cap = { requestId: asked.requestId, expiresAt: asked.expiresAt };
          await pauseActiveClock(deps.database, taskId, deps.now());
          await deps.controller.notify(taskId, "approval_needed", asked.prompt, asked.requestId);
        }
        continue;
      }
      next = undefined;
      if (raced.result.done === true) break;
      const outcome = await runRound(raced.result.value);
      if (outcome.kind === "not_started") return outcome;
      if (outcome.kind === "failed") {
        await reportBadOutcome(deps, taskId, { ended: outcome.text, capRequestId: cap?.requestId, lookAtCap });
        return { kind: "ended" };
      }
      if (outcome.kind === "parked") return { kind: "ended" };
      if (outcome.kind === "wait") {
        // s-quota-1: the task waits for a usage limit. The child is cancelled and its handle
        // dropped (the finally below), the session id stays on the row, and the host job resumes
        // the task when the limit has reset.
        return { kind: "ended" };
      }
      if (outcome.kind === "finish") break;
    }
  } catch (error) {
    // One try around the whole loop: an executor that throws ends the task as a failed result the
    // owner hears of — `record` alone left the row failed in silence (s-silent-1).
    await reportBadOutcome(deps, taskId, { ended: messageOf(error), capRequestId: cap?.requestId, lookAtCap });
  } finally {
    deps.handles.delete(taskId);
    // This driver will read no more events, so an ended or parked task must leave no live child.
    await handle.cancel().catch(() => undefined);
    // No driver, no running time: the banked clock waits for the next session (k-taskcap-1).
    await pauseActiveClock(deps.database, taskId, deps.now());
  }
  return { kind: "ended" };
}
