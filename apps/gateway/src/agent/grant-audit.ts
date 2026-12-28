// The audit of one write grant (s-sbx-2): what was decided about which path, and how. The line goes
// to the stage channel — the same one a model switch uses — and names the task, the normalised
// path, the outcome and how the decision was reached. The request row keeps the durable record of
// the decision; this line is what a reader of the log sees.
// Callers: agent/tasks.ts (the answer), agent/approvals.ts (the expiry), agent/run-task.ts (the
// host's own reports).

import type { AnswerOutcome } from "../executor/types";

/** What happened to a grant. */
export type GrantOutcome = "granted" | "denied" | "refused" | "expired" | "retried";

/** One audit line: the task, the normalised path, the outcome and how it was reached. */
export type GrantAudit = {
  /** The task the grant belongs to. */
  task: string;
  /** The normalised path (realpath), as the host resolved it. */
  path: string;
  /** What happened to the grant. */
  outcome: GrantOutcome;
  /**
   * How the decision was reached: the channel that answered (`voice`, `page`, `telegram`), or
   * `host` when the host refused it, `timeout` when nobody answered, `auto` for the one retry the
   * host allows itself.
   */
  via?: string;
};

/** The fields of the stage line: the task, the path, the outcome, the way — and nothing else. */
export const grantAuditFields = (audit: GrantAudit): Record<string, unknown> => ({
  task: audit.task,
  path: audit.path,
  outcome: audit.outcome,
  ...(audit.via === undefined ? {} : { via: audit.via }),
});

/** The `via` of a decision nobody answered. */
export const GRANT_VIA_HOST = "host";
export const GRANT_VIA_TIMEOUT = "timeout";
export const GRANT_VIA_AUTO = "auto";

/**
 * What the owner's answer did to a grant (s-sbx-2): the row's status, the task's state and the
 * audit line's outcome.
 *
 * A denied grant ends in `needs_attention`, like an expiry and a night without an answer: the task
 * asked for a path it did not get, and nothing else will ask again. A grant the host refuses at
 * the owner boundary (the path changed while the owner was reading) is `refused`, never
 * `approved`: the answer changed nothing.
 */
export type GrantDecision = {
  /** The request row's status after the answer. */
  status: "approved" | "denied" | "refused";
  /** The task's state after the answer. */
  state: "running" | "needs_attention";
  /** The audit line's outcome. */
  outcome: GrantOutcome;
};

export const grantDecision = (
  decision: "allow" | "deny",
  outcome: AnswerOutcome | undefined,
): GrantDecision => {
  if (decision === "deny") return { status: "denied", state: "needs_attention", outcome: "denied" };
  // A backend that does not report (the Claude one, a test's fake) applied the answer.
  if (outcome === undefined || outcome.outcome === "allowed")
    return { status: "approved", state: "running", outcome: "granted" };
  return { status: "refused", state: "needs_attention", outcome: "refused" };
};

/**
 * The path a tool input names for a grant, or undefined when the input is not a write grant. The
 * grant marker is one of the input's keys: the executor puts it there, so nothing the model says
 * can name a path of its own.
 */
export const grantPathOfInput = (input: unknown): string | undefined => {
  if (input === null || typeof input !== "object") return undefined;
  const grant = (input as { writeGrant?: unknown }).writeGrant;
  if (grant === null || typeof grant !== "object") return undefined;
  const path = (grant as { path?: unknown }).path;
  return typeof path === "string" ? path : undefined;
};

/**
 * The path a stored request names, or undefined when it is not a write grant. The row keeps the
 * redacted input, and the grant marker is one of its keys.
 */
export const grantPathOf = (inputRedacted: string | null | undefined): string | undefined => {
  if (inputRedacted === null || inputRedacted === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(inputRedacted);
  } catch {
    return undefined;
  }
  return grantPathOfInput(parsed);
};
