// One executor session's event handling, split from run-task.ts (s-split-rt).
// The driver owns polling and cleanup; a round preserves the order of the event's
// writes before deciding how a result ends the task.

import { config } from "../config";
import { DISTRIBUTION } from "../config/distribution";
import type { TaskEvent, TaskHandle } from "../executor/types";
import { FIXED_LINES } from "../voice/fixed-lines";
import { safePath } from "../voice/line-text";
import { scrubSecrets } from "./memory";
import { grantAuditFields, GRANT_VIA_AUTO, GRANT_VIA_HOST } from "./grant-audit";
import { recordGuardDecision } from "./friction-facts";
import { recordLibraryUse, useOfEvent } from "./library-use";
import { LOOP_RESULT_TEXT, loopGuard } from "./loop-guard";
import type { TaskRow } from "./task-model";
import { clockTime, parseUsageLimit } from "./usage-limit";
import type { RunTaskDeps } from "./run-task";

type ResultEvent = Extract<TaskEvent, { type: "result" }>;

export type AfterResultInput = {
  result: ResultEvent;
  /**
   * Present while the host still owns the task: the instant the result is read at, and the zone a
   * text without a zone of its own is read in.
   */
  wait_until?: { now: number; timeZone: string };
};
export type AfterResultDecision =
  | { kind: "finish" }
  | { kind: "wait_until"; resetAt: number };

/**
 * A usage limit whose text names its reset time waits for it, on every model and every time
 * (r-money-14): the limit is the provider's, and the task resumes by itself. A text that names no
 * time never waits.
 */
const decideUsageWait = (
  result: ResultEvent,
  wait_until: AfterResultInput["wait_until"],
): { kind: "wait_until"; resetAt: number } | undefined => {
  if (wait_until === undefined || result.ok) return undefined;
  const limit = parseUsageLimit(result.text, wait_until.now, wait_until.timeZone);
  return limit === undefined ? undefined : { kind: "wait_until", resetAt: limit.resetAt };
};

/**
 * Pure decision table: a result waits for a usage limit or finishes the task. The host runs no
 * check and never tells the executor to continue (r-check-1).
 */
export function decideAfterResult({ result, wait_until }: AfterResultInput): AfterResultDecision {
  return decideUsageWait(result, wait_until) ?? { kind: "finish" };
}

type RoundOutcome =
  | { kind: "continue" }
  | { kind: "finish" }
  | { kind: "parked" }
  | { kind: "wait" }
  | { kind: "failed"; text: string }
  | { kind: "not_started"; text: string };

type RoundContext = {
  taskId: string;
  handle: TaskHandle;
  model: string | undefined;
  progress(): void;
  lookAtCap(): Promise<boolean>;
  capRequestId?(): string | undefined;
};

/**
 * The event as it is recorded: a task on the distribution's subscription model costs the owner no USD, so
 * its result carries 0 instead of the executor's estimate of a price the owner does not pay
 * (s-tg-15). Every other model keeps the executor's own figure. That figure is the money the Today
 * sheet and the task cards show (`agent/history.ts`).
 */
const recordedEvent = (event: TaskEvent, model: string | undefined): TaskEvent => {
  // Retain the actual task model for a later review, across restarts and default-model switches.
  if (event.type === "init" && model !== undefined) return { ...event, model };
  return event.type === "result" && model !== undefined && DISTRIBUTION.isSubscriptionModel(model)
    ? { ...event, costUsd: 0 }
    : event;
};

/** How long after the limit resets the task resumes: a minute of margin, so the limit is really over. */
const RESUME_GRACE_MS = 60_000;

/**
 * s-quota-1: park the task until the usage limit resets. The row keeps its session id (the resume
 * needs it), the wait count goes up (a count, never a limit), and the owner hears one notice with
 * the time the code computed.
 */
const parkForUsageLimit = async (
  deps: Pick<RunTaskDeps, "database" | "controller" | "now">,
  taskId: string,
  resetAt: number,
): Promise<void> => {
  const until = clockTime(resetAt, config.quietHours.timeZone);
  await deps.database.run(
    `UPDATE ha_tasks
       SET state = 'needs_attention', revision = revision + 1, resume_at = ?,
           quota_waits = quota_waits + 1, last_evidence_text = ?, last_evidence_at = ?
     WHERE id = ?`,
    resetAt + RESUME_GRACE_MS,
    `waiting for the usage limit until ${until}`,
    deps.now(),
    taskId,
  );
  await deps.controller.notify(taskId, "failed", `waiting for the usage limit until ${until}`);
};

/** One handler per executor session: the existing guard state lives for the same session as before. */
export function createTaskRound(
  deps: Pick<
    RunTaskDeps,
    "database" | "controller" | "approvals" | "questions" | "host" | "language" | "onStage" | "now"
  >,
  context: RoundContext,
): (event: TaskEvent) => Promise<RoundOutcome> {
  const { taskId, handle, model } = context;
  /** s-guard-1: interrupts an executor that repeats one call, then ends the task when it persists. */
  const loop = loopGuard();
  /** The task's directory, where a relative path of its calls starts (k-libuse-1); read once. */
  let cwd: string | undefined;
  /** k-libuse-1: a library path a call named becomes one use row; a failure never fails the round (E3). */
  const recordUse = async (event: TaskEvent): Promise<void> => {
    try {
      cwd ??= (await deps.database.get<{ worktree_path: string | null }>(
        "SELECT worktree_path FROM ha_tasks WHERE id = ?", taskId,
      ))?.worktree_path ?? config.workspace.root;
      const use = useOfEvent(config.workspace.root, cwd, event);
      if (use !== undefined) await recordLibraryUse(deps.database, { at: deps.now(), ...use, by: `task:${taskId}` });
    } catch {
      // E3: the observation is lost, the task goes on.
    }
  };

  return async (event) => {
    // The executor never started: nothing is recorded and nothing is said, so the task can be
    // tried once more (s-quiet-1).
    if (event.type === "result" && event.startFailed === true) {
      return { kind: "not_started", text: event.text };
    }
    // s-quota-2: every failed result's own words become one stage line — scrubbed, the first 300
    // characters — written before the decision, so the ndjson mirror holds the real limit texts
    // the quota verify case checks the parser against, even when the task waits or ends here.
    if (event.type === "result" && !event.ok) {
      deps.onStage?.("task_failed_text", { task: taskId, model, text: scrubSecrets(event.text).slice(0, 300) });
    }
    // Any event is the executor alive: the stall clock starts over (s-stall-1).
    context.progress();
    if (event.type === "result") {
      const row = (await deps.database.get<TaskRow>(
        "SELECT * FROM ha_tasks WHERE id = ?", taskId,
      ))!;
      // s-quota-1: a usage limit waits for the limit to reset, and the host job resumes the task
      // when the limit is over. Only a task the host still owns waits: a cancel's own result is the
      // owner's stop, not a limit to wait out.
      const decision = decideAfterResult({
        result: event,
        wait_until: row.state === "running" || row.state === "waiting_user"
          ? { now: deps.now(), timeZone: config.quietHours.timeZone }
          : undefined,
      });
      if (decision.kind === "wait_until") {
        await parkForUsageLimit(deps, taskId, decision.resetAt);
        return { kind: "wait" };
      }
      const result = recordedEvent(event, model);
      if (await deps.controller.record(taskId, result, context.capRequestId?.()) === "cap_stopped") {
        if (await context.lookAtCap()) return { kind: "parked" };
        await deps.controller.record(taskId, result);
      }
      await deps.controller.finish(taskId, event);
      return { kind: "finish" };
    }
    // One verdict row per decision the gate made (s-aud-1), allow rows too. The event log keeps
    // nothing of it: the verdicts have their own table, so the page and the log are not flooded
    // with a row per tool call.
    if (event.type === "verdict") {
      await deps.approvals.recordVerdict(taskId, event);
      // k-frictionfacts-1: a gate's or reviewer's ask or denial is one guard row (E3 inside); an owner's answer is not a guard.
      if (event.verdict !== "allow" && event.layer !== "owner") {
        await recordGuardDecision(deps.database, {
          at: deps.now(), source: "executor", decision: event.verdict, reason: event.reason, tool: event.tool, input: event.input, task: taskId,
        });
      }
      if (await context.lookAtCap()) return { kind: "parked" };
      return { kind: "continue" };
    }
    await deps.controller.record(taskId, recordedEvent(event, model));
    if (event.type === "tool_use" || event.type === "host_call") await recordUse(event);
    // k-finding-1: a finding wakes the turn of the conversation that started the task. A task of the
    // old conversation (conv NULL) keeps the journal row alone: the old contact path would speak the text itself.
    if (event.type === "finding") {
      const owner = await deps.database.get<{ conv: string | null }>("SELECT conv FROM ha_tasks WHERE id = ?", taskId);
      if (owner?.conv != null) await deps.controller.notify(taskId, "finding", event.text);
    }
    if (event.type === "host_call") {
      const text = event.tool === "web_search"
        ? await deps.host?.webSearch?.(event.input.query, event.input) ?? "Web search is not available here."
        : event.tool === "web_fetch"
          ? await deps.host?.webFetch?.(event.input.url, event.input) ?? "Web fetch is not available here."
          : await deps.host?.runFeature?.(event.input.name, event.input.args) ?? "Feature runs are not available here.";
      handle.reply?.(event.requestId, text);
    }
    // The repeat counter (s-guard-1): the event is recorded first — it happened — then one
    // interrupt breaks the loop, and a second four of the same call ends the task, like the
    // stall watchdog's cancel: the ordinary failed end, one notice (s-silent-1).
    const repeat = loop.observe(event);
    if (repeat.kind === "interrupt") {
      await handle.steer("", "interrupt");
      return { kind: "continue" };
    }
    if (repeat.kind === "cancel") return { kind: "failed", text: LOOP_RESULT_TEXT };
    // Always the pair, the event first: a request row without its event is a question nobody asked.
    if (event.type === "approval_request") {
      const prompt = await deps.approvals.register(taskId, event, { handle });
      // The owner hears the same sentence `answer` binds to this request and this revision.
      if (prompt !== undefined) await deps.controller.notify(taskId, "approval_needed", prompt, event.requestId);
    }
    // The task's own question (s-ask-2): one row, one card on the phone, and the task waits for
    // the owner's tap; the answer is data in the tool result, never an approval.
    if (event.type === "question") {
      const asked = await deps.questions.register(taskId, event, { handle });
      // The voice line beside the card (s-ask-3): the owner hears that the task asks, and
      // answers it on the phone. A question answered by policy is said nothing about.
      if (asked !== undefined) await deps.controller.notify(taskId, "question", asked, event.requestId);
    }
    // A write grant the host refused (s-sbx-2): the owner is told, and the line is audited. No
    // card was made, because nobody was asked.
    if (event.type === "grant") {
      if (event.outcome === "refused") {
        const lines = FIXED_LINES[deps.language?.() ?? config.language];
        await deps.controller.notify(taskId, "failed", lines.writeRefused(taskId, safePath(event.path)));
      }
      deps.onStage?.(
        "write_grant",
        grantAuditFields({
          task: taskId,
          path: event.path,
          outcome: event.outcome,
          via: event.outcome === "retried" ? GRANT_VIA_AUTO : GRANT_VIA_HOST,
        }),
      );
    }
    // Check at the state write too, so an approval or resumed init need not wait for a tick.
    if (await context.lookAtCap()) return { kind: "parked" };
    return { kind: "continue" };
  };
}
