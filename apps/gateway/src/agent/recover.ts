// Restart recovery of m3-recovery c-a: the one pass that starts together with Pi Durable's
// `resume()` — neither waits for the other (`run.ts`) — and runs before the page opens. It reads
// `ha_tasks`, not Pi Durable: the row is the task's own truth, and this pass is the only writer of
// a restarted row's state.
//
// Three facts shape it (architecture 7 and 11, probes/durable/FINDINGS.md): an executor child
// outlives a SIGKILL of this process, so its process group is killed before anything is resumed; a
// `tool_use` without its `tool_result` may have run, so its outcome is unknown and the task waits for
// the owner, never a rerun; a stored Claude session id resumes fine, so the session is resumed rather
// than briefed again.
//
// One tool call in flight is known (k-askhold-1): ask_owner has no effect, and its whole outcome is
// its pending `question` request. A task whose one call with no result is ask_owner, with exactly
// one pending question and a stored session, is held: its row and request stay as they are, no
// executor runs, and a stand-in handle (`executor/held.ts`) starts the stored session once the
// question is settled, with the question's result in the first prompt.

import { execFileSync } from "node:child_process";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { emitAttentionChanged } from "../channels/page/attention-events";
import { holdQuestion } from "../executor/held";
import { answerNote, reconcileQuestion, type HeldQuestion, type OpenCap } from "./question-delivery";
import { askResult } from "../executor/pi-wire";
import type { TaskState } from "../types";
import { resumeRecap, type RecapEvent } from "./resume-recap";
import { pauseStaleClock } from "./active-clock";
import {
  TIME_CAP_MS,
  driveSession,
  processStartOf,
  reportBadOutcome,
  type RunTaskDeps,
  type TaskRow,
} from "./run-task";

/** A task is over; nothing here changes it (docs/phase-1.md section 2, "Late events"). */
const TERMINAL_STATES: readonly TaskState[] = ["completed", "failed", "cancelled"];
const TERMINAL_SQL = TERMINAL_STATES.map((state) => `'${state}'`).join(", ");

export type RecoverDeps = RunTaskDeps & {
  /** `process.kill(-pgid, "SIGKILL")`: the leftover executor and everything it spawned. */
  killGroup?(pgid: number): void;
  /** `process.kill(pid, 0)` in a try/catch: whether the stored pid still exists. */
  isAlive?(pid: number): boolean;
};

/** What the pass did; a log line and the tests read it. */
export type RecoverySummary = {
  killed: number;
  resumed: number;
  needsAttention: number;
  failed: number;
  expired: number;
  /** Tasks whose open ask_owner question was held over the restart (k-askhold-1). */
  held: number;
};

type RecoveryRow = TaskRow & {
  id: string;
  state: TaskState;
  executor_pid: number | null;
  executor_pgid: number | null;
  executor_pid_start: string | null;
  in_flight_tool_seq: number | null;
  timeout_at: number | null;
  /** s-prog-3: the host sentence a stopped task resumes with; NULL for every other park. */
  stop_note?: string | null;
  /** The revision the row was read at: the claim in `resumeParkedTask` is on it. */
  revision: number;
};

/** A parked task the host job resumes: it waits for a usage limit and keeps its session (s-quota-1). */
export type ParkedRow = RecoveryRow & { session_id: string };

/** The signals both reap paths need, resolved once by each caller: the pass or the watchdog round. */
type ReapSignals = {
  database: SqliteDatabase;
  killGroup(pgid: number): void;
  isAlive(pid: number): boolean;
  processStart(pid: number): string | undefined;
};

/**
 * The one kill path of a stored executor, shared by the startup pass and the watchdog round
 * (architecture 7). The group is killed only while the stored pid is still that same process — the
 * start time tells a recycled pid from the executor we stored, and another process's pid is never
 * signalled — and either way the stored numbers are cleared: they no longer name anything to act
 * on. Returns the pgid it killed.
 */
const reapOne = async (
  deps: ReapSignals,
  row: { id: string; executor_pid: number | null; executor_pgid: number | null; executor_pid_start: string | null },
): Promise<number | undefined> => {
  if (row.executor_pid === null || row.executor_pgid === null) return undefined;
  const sameProcess =
    deps.isAlive(row.executor_pid) && deps.processStart(row.executor_pid) === row.executor_pid_start;
  if (sameProcess) deps.killGroup(row.executor_pgid);
  await deps.database.run(
    "UPDATE ha_tasks SET executor_pid = NULL, executor_pgid = NULL, executor_pid_start = NULL WHERE id = ?",
    row.id,
  );
  return sameProcess ? row.executor_pgid : undefined;
};

const killGroupOf = (pgid: number): void => {
  process.kill(-pgid, "SIGKILL");
};

const isAliveOf = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** This process's own group, read once: the one group a stored pgid must never name. */
let ownPgid: number | undefined;
const ownPgidOf = (): number => {
  if (ownPgid === undefined) {
    try {
      ownPgid = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }));
    } catch {
      ownPgid = -1;
    }
  }
  return ownPgid;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Resume one stored session: the executor continues the session the row names, with the recap as
 * its first prompt. A failure is the owner's to hear: the task is recorded, finished and said.
 */
const resumeSession = async (
  deps: RecoverDeps,
  row: RecoveryRow,
  sessionId: string,
  recap: string,
  capAt: number,
  openCap?: OpenCap,
): Promise<void> => {
  try {
    // Both backends use the objective as their first prompt. The recap must arrive in that
    // prompt, before the model starts working; it is never a second, queued instruction.
    await driveSession(deps, row.id, { ...row, objective: recap, originalObjective: row.objective }, sessionId, capAt, openCap);
  } catch (error) {
    // The failure is recorded, finished and said through the rule's one home (s-silent-1).
    await reportBadOutcome(deps, row.id, { ended: messageOf(error) });
  }
};

/**
 * Hold one task over the restart (k-askhold-1): no row is written and nothing is said. The driver
 * runs as for a resume, on the row's own cap, but its executor is the stand-in; the question's
 * settling calls `start`, which records the call's result (so the store has no call in flight),
 * builds the recap from the events as they are then (a steer given while held is in them) and
 * resumes the stored session with it.
 */
const holdTask = (deps: RecoverDeps, row: RecoveryRow, sessionId: string, held: HeldQuestion, capAt: number, openCap?: OpenCap): void => {
  const holdDeps: RecoverDeps = {
    ...deps,
    startExecutor: (kind, params) =>
      holdQuestion({ requestId: held.requestId, sessionId }, async (answer) => {
        const result = askResult(held.options, answer);
        await deps.controller.record(row.id, { type: "tool_result", toolUseId: held.callId, text: result });
        const history = await deps.database.all<RecapEvent>(
          "SELECT kind, payload, created_at FROM ha_task_events WHERE task = ? ORDER BY seq",
          row.id,
        );
        const note = answerNote(held.question, result);
        return deps.startExecutor(kind, { ...params, objective: resumeRecap({ objective: row.objective, note }, history) });
      }),
  };
  // The objective given here is never sent: the stand-in's start replaces it with the recap.
  void resumeSession(holdDeps, row, sessionId, row.objective, capAt, openCap);
};

/**
 * s-quota-1: resume a task that waited for a usage limit. The stored session id is resumed
 * through the restart's path, with a fresh hour: the stored `timeout_at` is long past, and the
 * time cap's approval would ask the owner at night for a task that is not late.
 */
export async function resumeParkedTask(
  deps: RecoverDeps,
  row: ParkedRow,
  now: number,
): Promise<void> {
  const capAt = now + TIME_CAP_MS;
  // The task is not parked any more: `resume_at` is cleared, so the job does not pick it up a
  // second time (a session that fails to start ends in needs_attention and waits for the owner).
  // The claim is atomic on the row as it was read: a task cancelled (or moved on) since then
  // changes no row, and nothing is resumed.
  const claimed = await deps.database.runCounted(
    `UPDATE ha_tasks SET state = 'recovering', revision = revision + 1, resume_at = NULL, stop_note = NULL, timeout_at = ?
       WHERE id = ? AND state = 'needs_attention' AND revision = ?`,
    capAt,
    row.id,
    row.revision,
  );
  if (claimed !== 1) return;
  // The recap (i69): what the task was doing when it was parked, from the row and the stored
  // events — built by code, never by the model.
  const history = await deps.database.all<RecapEvent>(
    "SELECT kind, payload, created_at FROM ha_task_events WHERE task = ? ORDER BY seq",
    row.id,
  );
  void resumeSession(deps, row, row.session_id, resumeRecap({ ...row, ...(row.stop_note ? { note: row.stop_note } : {}) }, history), capAt);
}

/**
 * Run once at startup, starting together with `resume()` — neither waits for the other — and
 * before the page opens: bring every non-terminal task to
 * where a restart leaves it. Idempotent — a second call right after changes nothing, because the
 * first one leaves no leftover pid, no stale in-flight tool and no pending request it owns.
 *
 * The order is fixed: a pending request is the previous process's question — the `canUseTool`
 * promise behind it died with that process, so a "yes" after the restart would approve nothing,
 * and a task this pass resumes has its stale requests settled as expired before the session
 * starts and asks again with a new id (i46). A task already waiting for the owner — one the
 * startup expiry just moved there (i58) — is skipped, never resumed. The rest are resumed with a
 * recap of what they were doing, built from the row and the stored events (i69).
 *
 * A tool call in flight sends the task to `needs_attention`, with one exception (k-askhold-1): a
 * task not already there, with a stored session, whose one call with no result is ask_owner and
 * which has exactly one pending question, is held (a time cap still pending stays open beside it,
 * evo-p1-fix). Its row and its question stay as they are, so
 * the card on the phone still works; nothing is said; a stand-in handle resumes the stored session
 * when a tap, the owner's words, the clock or an interrupt steer settles the question.
 */
export async function recoverTasks(deps: RecoverDeps): Promise<RecoverySummary> {
  const summary: RecoverySummary = { killed: 0, resumed: 0, needsAttention: 0, failed: 0, expired: 0, held: 0 };
  const killGroup = deps.killGroup ?? killGroupOf;
  const isAlive = deps.isAlive ?? isAliveOf;
  const processStart = deps.processStart ?? processStartOf;
  const at = deps.now();
  /** Tasks this pass left waiting for the owner: their pending request is no live question. */
  const waiting = new Set<string>();

  /** Retire every pending request of one task: the promise that would have received the answer is
   * gone. `expired` for a task this pass resumes — the question ran out with the process — and
   * `invalidated` for one it leaves waiting for the owner. */
  const settlePending = async (taskId: string, status: "expired" | "invalidated"): Promise<void> => {
    await deps.database.run(
      "UPDATE ha_requests SET status = ?, answered_at = ? WHERE task = ? AND status = 'pending'",
      status,
      at,
      taskId,
    );
    emitAttentionChanged();
  };

  // A deadline that passed while nothing was running is over: `answer` rejects the expired request.
  // Before the rows are read, so a request that is merely late is expired and not invalidated too.
  summary.expired = (await deps.approvals.expireDue(at)).length;

  const rows = await deps.database.all<RecoveryRow>(
    `SELECT * FROM ha_tasks WHERE state NOT IN (${TERMINAL_SQL}) ORDER BY created_at, rowid`,
  );

  for (const row of rows) {
    // A session this process already drives is not a leftover: it must not be killed or resumed twice.
    if (deps.handles.has(row.id)) continue;

    // (a) The executor of the previous process, through the one kill path the watchdog round shares
    // (s-reap-1): killed only while the pid is that same process, and either way the stored numbers
    // no longer name anything to act on.
    if ((await reapOne({ database: deps.database, killGroup, isAlive, processStart }, row)) !== undefined) {
      summary.killed += 1;
    }
    // The previous process's running clock stops at its newest event; the banked time carries over (k-taskcap-1).
    await pauseStaleClock(deps.database, row.id, at);

    // A cross-day proposal card waits with zero running executor (k-proactive-1): leave the task and
    // its pending proposal untouched across restarts — even if an earlier run left an unpaired
    // `tool_use` event — until the owner answers or `expireDue` retires it.
    if (
      (await deps.database.get<{ id: string }>(
        "SELECT id FROM ha_requests WHERE task = ? AND kind = 'proposal' AND status = 'pending' LIMIT 1",
        row.id,
      )) !== undefined
    ) {
      continue;
    }

    // (b) A tool call without its result may have run: the outcome is unknown, so nothing is resumed
    // or rerun and the owner is asked what to do. A row already in that state is left as it is, which
    // is what makes a second pass a no-op.
    const recovery = await deps.database.transaction((tx) => reconcileQuestion(tx, row, at));
    if (recovery.kind === "hold" && row.session_id !== null) {
      holdTask(deps, row, row.session_id, recovery.question, row.timeout_at ?? at + TIME_CAP_MS, recovery.cap);
      summary.held += 1;
      continue;
    }
    if (recovery.kind === "resume" && row.session_id !== null) {
      void resumeSession(deps, row, row.session_id, recovery.recap, row.timeout_at ?? at + TIME_CAP_MS, recovery.cap);
      summary.resumed += 1;
      continue;
    }
    if (recovery.kind === "blocked") {
      if (row.state !== "needs_attention") {
        const evidence = recovery.evidence;
        await deps.database.run(
          `UPDATE ha_tasks
             SET state = 'needs_attention', revision = revision + 1,
                 last_evidence_text = ?, last_evidence_at = ?
           WHERE id = ?`,
          evidence,
          at,
          row.id,
        );
        // The park itself is said: nothing else will tell the owner (s-silent-1).
        await reportBadOutcome(deps, row.id, { attention: evidence });
        summary.needsAttention += 1;
        waiting.add(row.id);
      }
      continue;
    }

    // (c) A task already waiting for the owner — the startup expiry just moved it there (i58), or a
    // previous pass did — is not resumed: the owner decides what is next.
    if (row.state === "needs_attention") continue;

    // The owner's cancel survives the restart: no live driver remains to confirm it.
    if (row.state === "cancel_requested") {
      waiting.add(row.id);
      await reportBadOutcome(deps, row.id, { ended: "cancelled before the restart" });
      continue;
    }

    // (d) An executor already ran: the stored session is resumed, not briefed again, on the backend
    // the row names (`row.executor`). It runs past this call — the page must open while the task
    // continues — so nothing here awaits its end.
    if (row.session_id !== null) {
      // The stale request is settled as expired before the resume (i46): the resumed session asks
      // again with a new id, and a request it asks after this point must stay pending.
      await settlePending(row.id, "expired");
      await deps.database.run(
        "UPDATE ha_tasks SET state = 'recovering', revision = revision + 1 WHERE id = ?",
        row.id,
      );
      // The recap (i69): what the task was doing when the process died, from the row and the
      // stored events — built by code, never by the model.
      const history = await deps.database.all<RecapEvent>(
        "SELECT kind, payload, created_at FROM ha_task_events WHERE task = ? ORDER BY seq",
        row.id,
      );
      // The stored cap is the task's own hour; a task that never had one gets it now.
      void resumeSession(deps, row, row.session_id, resumeRecap(row, history), row.timeout_at ?? at + TIME_CAP_MS);
      summary.resumed += 1;
      continue;
    }

    // (e) No session and never started: there is nothing to resume, so the task fails and the owner
    // hears why instead of watching a row that never moves.
    if (row.state === "starting") {
      await reportBadOutcome(deps, row.id, { ended: "the task never started before the restart" });
      summary.failed += 1;
      waiting.add(row.id);
    }
  }

  // For a task left waiting or ended here the question died with the process, so a "yes"
  // must approve nothing.
  for (const taskId of waiting) {
    await settlePending(taskId, "invalidated");
  }

  return summary;
}

/** What the watchdog round needs: the rows' database, one stage line and the signal seams. */
export type ReapDeps = Pick<RunTaskDeps, "database" | "onStage"> & {
  killGroup?(pgid: number): void;
  isAlive?(pid: number): boolean;
  processStart?(pid: number): string | undefined;
  /** This process's own group; the default reads it once through `ps`. */
  ownPgid?(): number;
};

/**
 * The watchdog round's half of the reap (architecture 7, s-reap-1): an executor process group that
 * outlived its task — the row is terminal and the stored pid is still that same live process — is
 * killed, and one `reaped` line is said with the task and the pgid. A pgid of a live task, or one
 * that is already gone, is never touched; nor are pid 0, 1 or this process's own group. A kill
 * clears the stored numbers, so the next round is a no-op for the same row.
 */
export async function reapTerminalExecutors(deps: ReapDeps): Promise<void> {
  const killGroup = deps.killGroup ?? killGroupOf;
  const isAlive = deps.isAlive ?? isAliveOf;
  const processStart = deps.processStart ?? processStartOf;
  const own = deps.ownPgid ?? ownPgidOf;
  const rows = await deps.database.all<{
    id: string;
    executor_pid: number | null;
    executor_pgid: number;
    executor_pid_start: string | null;
  }>(
    `SELECT id, executor_pid, executor_pgid, executor_pid_start
       FROM ha_tasks WHERE state IN (${TERMINAL_SQL}) AND executor_pgid IS NOT NULL`,
  );
  for (const row of rows) {
    // The numbers no signal may ever touch: pid 0, pid 1 and this process's own group.
    if (row.executor_pgid <= 1 || row.executor_pgid === own()) continue;
    if ((await reapOne({ database: deps.database, killGroup, isAlive, processStart }, row)) !== undefined) {
      deps.onStage?.("reaped", { task: row.id, pgid: row.executor_pgid });
    }
  }
}
