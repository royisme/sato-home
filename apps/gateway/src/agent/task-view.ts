import type { ExecutorKind } from "../executor";
import type { TaskProgress } from "./task-model";
import type { TaskState } from "../types";

/** What `get_task_status` shows; the real controller reads it from `ha_tasks` in m2-c. */
export type TaskView = {
  taskId: string;
  projectId: string;
  state: TaskState;
  phase: string;
  revision: number;
  latestEvidence: string;
  /** Epoch milliseconds. */
  latestEvidenceAt: number;
  /** Epoch milliseconds; the row's `created_at`, where the Today sheet's task row starts (s-ui-a). */
  createdAt: number;
  /** The pending approval this task waits on, when it waits for one. */
  requestId?: string;
  /** The digest of that approval's action: a voice or page answer must pass it back (architecture 8). */
  digest?: string;
  /** The task's own words: the page's title is its first line (ui-protocol v1). */
  objective?: string;
  /** `ha_tasks.executor`: the backend the task runs on, which the page shows by name. */
  executor?: ExecutorKind;
  /**
   * The card's data (s-prog-7): title, elapsed minutes, stage with its n/total, the running
   * tool's class and minutes, the last output line and the minutes without output. The model
   * phrases it in the owner's language; every number was computed by code.
   */
  progress?: TaskProgress;
};

/** One question waiting for the owner's answer, as the status view shows it. */
export type PendingRequest = {
  requestId: string;
  taskId: string;
  /** The row's own kind: the `ap:` buttons refuse a `question` row (s-ask-2). */
  kind?: "approval" | "time_cap" | "write_grant" | "host_exec" | "question" | "proposal";
  prompt: string;
  /** The short, language-neutral summary the host's approval ask speaks (i79, approval-summary.ts). */
  summary: string;
  /** What the page must send back with the decision: the revision and the action's digest. */
  revision?: number;
  digest?: string;
  /** Epoch milliseconds; the page shows a deadline when the controller has one. */
  deadlineAt?: number;
  /** `high` when the policy refuses the parked call as destructive (claude/policy.ts), else normal. */
  risk?: "normal" | "high";
};
