// UI protocol v1 (docs/ui-protocol.md): the snapshot the owner's page renders, and the pure mappers
// from what the gateway already has. Caller: channels/page/gateway.ts, which sends one snapshot after each
// `state` push. The old page.html ignores the message; the loop's synchronizer reconciles it.
//
// Everything here is a pure function of `GatewayState` and its metadata: no clock, no database, no
// policy call. `agent` comes from the row's executor (written at start, kept across a restart), and
// the approval's `risk` from the policy verdict the controller already computed (agent/tasks.ts).

import type { History } from "../../agent/history";
import type { OpenNotes } from "../../agent/open-notes";
import type { PendingRequest, TaskView } from "../../agent/tools";
import type { ExecutorKind } from "../../executor";
import type { Notification as TaskNotification, TaskState } from "../../types";
import type { GatewayState } from "./gateway";
import type { OralApprovalView } from "../../voice/oral-approval";
import type { VoiceState } from "../../voice/scheduler";

export type TaskStatus = "running" | "waitingApproval" | "completed" | "failed" | "attention" | "cancelled";

/** The agent a task's row runs on; the page shows the name of the backend, not its key. */
export type AgentName = "Pi" | "Codex" | "Claude Code";

export type Task = {
  id: string;
  agent: AgentName;
  title: string;
  status: TaskStatus;
  summary: string;
  /** No source yet: the page shows an indeterminate bar (v1). */
  progress: number | null;
  updatedAt: number;
  /** The row's `created_at`: where the Today sheet's task row starts (s-ui-a). */
  startedAt: number;
  /** The raw `ha_tasks.state`. */
  state: TaskState;
  revision: number;
  projectId: string;
};

export type Approval = {
  /** The `ha_requests` id, the same value a spoken or page answer applies. */
  id: string;
  taskId: string;
  command: string;
  /** The short, language-neutral summary of the action (approval-summary.ts); the host speaks it. */
  summary: string;
  risk: "normal" | "high";
  deadlineAt?: number;
  status: "pending" | "resolved";
  decision?: "approve" | "reject";
  revision: number;
  digest: string;
};

export type Notification = {
  id: string;
  taskId: string;
  kind: "approval_needed" | "question" | "failed" | "completed" | "reminder";
  text: string;
};

export type Snapshot = {
  type: "snapshot";
  version: 1;
  sessionId: string;
  /** Grows by 1 per push within one session. */
  seq: number;
  voice: VoiceState;
  tasks: Task[];
  approvals: Approval[];
  notifications: Notification[];
  /** The spoken approval window (s-oral-4), mapped as is; null when no ask is live. */
  oralApproval: OralApprovalView | null;
  /** The Today sheet's rows (s-ui-a): today's approvals and tasks in the owner's zone. */
  history: History;
  /** OPEN.md's three sections (s-ui-a); null when the file is not there yet. */
  notes: OpenNotes | null;
};

/** What the gateway knows about the push itself; the rest is the state's. */
export type SnapshotMeta = {
  sessionId: string;
  seq: number;
};

/** `ha_tasks.executor` -> the agent name the page shows; old rows are Claude's (db migration 7). */
const AGENT: Record<ExecutorKind, AgentName> = { pi: "Pi", codex: "Codex", claude: "Claude Code" };

export const agentOf = (executor: ExecutorKind | undefined): AgentName =>
  executor === undefined ? AGENT.claude : AGENT[executor];

/**
 * `ha_tasks.state` -> the page's five statuses plus attention and cancelled. A cancel still on its
 * way stays "running": the task is not over until the executor's final result says so.
 */
export const statusOf = (state: TaskState): TaskStatus => {
  switch (state) {
    case "waiting_user":
      return "waitingApproval";
    case "needs_attention":
      return "attention";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "queued":
    case "starting":
    case "recovering":
    case "running":
    case "cancel_requested":
      return "running";
  }
};

/** The objective's first line: what the owner said the task is, not the whole brief. */
export const titleOf = (objective: string | undefined, fallback: string): string => {
  const first = (objective ?? "").split("\n")[0]?.trim() ?? "";
  return first === "" ? fallback : first;
};

const toTask = (view: TaskView): Task => ({
  id: view.taskId,
  agent: agentOf(view.executor),
  title: titleOf(view.objective, view.taskId),
  status: statusOf(view.state),
  summary: view.latestEvidence,
  progress: null,
  updatedAt: view.latestEvidenceAt,
  startedAt: view.createdAt,
  state: view.state,
  revision: view.revision,
  projectId: view.projectId,
});

/** One pending `ha_requests` row. The page answers it with its revision and digest, which it shows. */
const toApproval = (request: PendingRequest): Approval => ({
  id: request.requestId,
  taskId: request.taskId,
  command: request.prompt,
  summary: request.summary,
  risk: request.risk ?? "normal",
  ...(request.deadlineAt === undefined ? {} : { deadlineAt: request.deadlineAt }),
  status: "pending",
  revision: request.revision ?? 0,
  digest: request.digest ?? "",
});

/** A `note` or `self_input` row is an input of a conversation and never on the page (k-self-1). */
const shown = (notification: TaskNotification): notification is TaskNotification & { kind: Notification["kind"] } =>
  notification.kind !== "note" && notification.kind !== "self_input";

const toNotification = (notification: TaskNotification & { kind: Notification["kind"] }): Notification => ({
  id: notification.id,
  taskId: notification.taskId,
  kind: notification.kind,
  text: notification.text,
});

/** The whole state as one snapshot: sent on connect and after every `state` push. */
export function toSnapshot(state: GatewayState, meta: SnapshotMeta): Snapshot {
  return {
    type: "snapshot",
    version: 1,
    sessionId: meta.sessionId,
    seq: meta.seq,
    voice: state.voice,
    tasks: state.tasks.map(toTask),
    approvals: state.requests.map(toApproval),
    notifications: state.notifications.filter(shown).map(toNotification),
    oralApproval: state.oralApproval,
    history: state.history,
    notes: state.notes,
  };
}

/** What the page sends to answer one approval; the gateway is idempotent on `commandId`. */
export type ApprovalCommand = {
  type: "approval";
  commandId: string;
  approvalId: string;
  decision: "approve" | "reject";
  revision: number;
  digest: string;
};

/** What the page sends to stop the spoken reply (no taskId) or one task (taskId). */
export type StopCommand = { type: "stop"; taskId?: string };

export type CommandResult = "applied" | "stale" | "expired" | "duplicate";
