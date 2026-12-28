// The task store's data model, shared by every part of the controller: the launch and options
// types, the row shapes, the state constants and the SQL fragments built from them, and the pure
// rules that turn an executor event into task state (`evidenceOf`, `stateAfter`), pick the next
// event `seq` (`nextSeq`) or measure a request's risk (`riskOf`).
// Who calls this file: agent/tasks.ts (the `SqliteTaskController`) and agent/task-completion.ts
// (`notifyTask`, `finishTask`). It imports from neither, so the dependency is acyclic:
//
//   task-model.ts  <-  tasks.ts
//                  <-  task-completion.ts

import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { decide, type Scope } from "../claude/policy";
import { inside } from "../claude/scope";
import { splitFileLines } from "./deliverables";
import type { ExecutorKind } from "../executor";
import type { TaskEvent, TaskHandle, TaskLive } from "../executor/types";
import type { Notifier } from "../reach/notify";
import type { Notification, TaskState } from "../types";
import type { Lang } from "../voice/host-lines";
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import type { CommandRunner } from "./checks";
import type { StartApi } from "./tools";

/** What `launch` receives once the row is committed: the task's directory and what the executor is told. */
export type LaunchedTask = {
  taskId: string;
  /** The real path of the directory the task runs in, inside the agent home. */
  cwd: string;
  objective: string;
  constraints: string[];
  acceptance: string[];
  /** The model one `start_task` call asked for (s-tg-12); absent, the default applies. */
  model?: string;
};

/** m2-e supplies the real launch; m2-c's tests pass a fake that records the call. `api` is the
 * `start_task` call's own: `createLaunch` makes the background task on it. */
export type LaunchTask = (task: LaunchedTask, api?: StartApi) => Promise<void>;

export type SqliteTaskControllerOptions = {
  database: SqliteDatabase;
  /** The agent's home (`config.workspace.root`): a task runs in it or in a directory inside it. */
  root: string;
  /** Epoch milliseconds; a test pins the evidence time. */
  now(): number;
  launch: LaunchTask;
  /**
   * Production preflight: the storage and the executor must be ready before a task is created.
   * `undefined` means ready; a string is the cause in plain words, and the owner reads it in the
   * normal reply (s-quiet-1).
   */
  health?(): Promise<string | undefined>;
  /**
   * The backend a new task is created with; written on the row so the task keeps it across a
   * restart. Absent, the config default applies (tests that do not care take it).
   */
  executor?: ExecutorKind;
  /** task id -> the live executor handle; m2-e registers one per task and removes it at the end. */
  handles?: Map<string, TaskHandle>;
  /** Where m2-g routes a notification (the scheduler); absent, the row is written and nothing is said. */
  announce?(notification: Notification): void | Promise<void>;
  /**
   * The durable notifier (r-b): the rows it writes are the ones the contact task speaks. Absent,
   * `notify` writes its own row, as it did before.
   */
  notifier?: Notifier;
  /** `runChecks`' runner. No reader since the finisher runs no check (s-done-2); kept for the
   * checks seam a later tool may call, and for the tests that fake it. */
  run?: CommandRunner;
  /** `runChecks`' "is this a git working tree?"; kept with `run` (no reader since s-done-2). */
  isRepository?: (directory: string) => boolean;
  /**
   * The language of the fixed lines of a finished task (s-real-1). Absent: the owner's own
   * persisted language (`config.language`).
   */
  language?: () => Lang;
  /**
   * One audit line on the stage channel (s-sbx-2): what happened to a write grant — granted,
   * denied, refused or expired — with the task, the path and the channel that decided it.
   */
  /** Optional staging tree limits override for isolated proactive tasks (k-proactive-1); tests inject small caps. */
  stagingLimits?: { maxFileBytes?: number; maxTreeBytes?: number; maxFiles?: number };
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export type ResultEvent = Extract<TaskEvent, { type: "result" }>;

export type SteerResult = "received" | "pending" | "conflict";
export type Rejection = "expired" | "stale" | "unknown" | "ambiguous";

export type RequestRow = {
  id: string;
  task: string;
  kind: "approval" | "time_cap" | "write_grant" | "host_exec" | "question" | "proposal";
  task_revision: number;
  tool: string | null;
  /** The redacted input of the request; a write grant keeps its path here (s-sbx-2). */
  input_redacted: string | null;
  status: "pending" | "answered" | "approved" | "denied" | "expired" | "invalidated" | "refused";
  expires_at: number;
  action_digest: string;
  created_at: number;
};

/** Corrupt stored choices must not break the rest of a page or turn into valid buttons. */
export function questionOptions(input: string | null): string[] {
  try {
    const options: unknown = JSON.parse(input ?? "[]");
    return Array.isArray(options) && options.every((value) => typeof value === "string") ? options : [];
  } catch {
    return [];
  }
}

export type TaskRow = {
  id: string;
  project: string;
  objective: string;
  /** `ha_tasks.title`: the short name `start_task` took (s-prog-5); NULL for older rows. */
  title: string | null;
  executor: ExecutorKind;
  goal_rounds_max: number | null;
  goal_round: number;
  goal_failure_digest: string | null;
  state: TaskState;
  revision: number;
  session_id: string | null;
  in_flight_tool_seq: number | null;
  last_evidence_text: string | null;
  last_evidence_at: number | null;
  created_at: number;
};

/** A task is over; nothing after this changes it (docs/phase-1.md section 2, "Late events"). */
export const TERMINAL_STATES: readonly TaskState[] = ["completed", "failed", "cancelled"];

/** A task a steer still reaches: the executor session is open for input (docs/phase-1.md section 3). */
export const STEERABLE_STATES: readonly TaskState[] = ["running", "waiting_user"];
export const TERMINAL_SQL = TERMINAL_STATES.map((state) => `'${state}'`).join(", ");

/** The focused task: the latest one that is not over, else the latest one of all. */
export const FOCUSED_SQL = `SELECT * FROM ha_tasks
  ORDER BY CASE WHEN state IN (${TERMINAL_SQL}) THEN 1 ELSE 0 END, created_at DESC, rowid DESC
  LIMIT 1`;

/** The latest task that still runs, for the one-write-task-at-a-time refusal. A task parked in
 * needs_attention waits for the owner, writes nothing, and is not the one active write task (i61). */
export const ACTIVE_SQL = `SELECT * FROM ha_tasks WHERE state NOT IN (${TERMINAL_SQL}, 'needs_attention') ORDER BY created_at DESC, rowid DESC LIMIT 1`;

/** A task's name for the card, /status and the status view: its title, else the objective's first line. */
export const titleOf = (row: { title: string | null; objective: string }): string =>
  row.title?.trim() || row.objective.trim().split("\n")[0]!.trim();

/** The task's own name for the phone (`ha_tasks.title`, s-done-1): `null` for a task without
 * one — the caller falls back to the first 8 characters of the id, never the whole uuid. */
export const taskTitle = (
  database: SqliteDatabase,
  taskId: string,
): Promise<string | null> =>
  database
    .get<{ title: string | null }>("SELECT title FROM ha_tasks WHERE id = ?", taskId)
    .then((row) => row?.title ?? null);

/** The tool classes the card and `get_task_status` speak (s-prog-4, s-prog-7): a raw tool name
 * never reaches the owner. `work` is the class of anything the table does not name. */
export type ToolClass = "run" | "change" | "read" | "work";
const TOOL_CLASSES: Record<string, Exclude<ToolClass, "work">> = {
  bash: "run",
  host_exec: "run",
  exec: "run",
  edit: "change",
  write: "change",
  read: "read",
  grep: "read",
  find: "read",
  ls: "read",
  glob: "read",
};
export const toolClassOf = (tool: string): ToolClass => TOOL_CLASSES[tool.toLowerCase()] ?? "work";

/** The card's data for one task (s-prog-7): every field is computed here in code, so the model
 * only phrases it in the owner's language. Built from the same sources as the Telegram card: the
 * row plus the executor's live record. */
export type TaskProgress = {
  /** The card's title: the `start_task` title, else the objective's first line, cut at 80. */
  title: string;
  /** Whole minutes since the task started; only while the task still runs. */
  elapsedMin?: number;
  /** The stage line: the latest report_progress — its n/total inside — else the last evidence. */
  stage?: string;
  /** The running tool's class and whole minutes since it began. */
  tool?: { toolClass: ToolClass; min: number };
  /** The last line a running tool printed. */
  line?: string;
  /** Whole minutes without new output; absent before any output. */
  silentMin?: number;
};

/** One task's progress (s-prog-7): the same values the card text shows, from the row and the live
 * record of the same instant. The stage keeps the card's cut (300) and file-line stripping. */
export const progressOf = (row: TaskRow, live: TaskLive | undefined, nowMs: number): TaskProgress => {
  const summary = live?.report || row.last_evidence_text;
  const stage =
    summary === null || summary === undefined ? undefined : splitFileLines(summary).text.slice(0, 300);
  const first = live?.tools[0];
  return {
    title: titleOf(row).slice(0, 80),
    ...(TERMINAL_STATES.includes(row.state)
      ? {}
      : { elapsedMin: Math.floor((nowMs - row.created_at) / 60000) }),
    ...(stage === undefined || stage === "" ? {} : { stage }),
    ...(first === undefined
      ? {}
      : { tool: { toolClass: toolClassOf(first.kind), min: Math.floor((nowMs - first.startedAt) / 60000) } }),
    ...(live === undefined || live.line === "" ? {} : { line: live.line }),
    ...(live === undefined || live.movedAt <= 0 ? {} : { silentMin: Math.floor((nowMs - live.movedAt) / 60000) }),
  };
};

/** The line `get_task_status` shows for one event; a tool result can be a whole check's output. */
/**
 * The approval's risk for the page: `high` when the policy refuses the parked call as destructive
 * (a write outside the agent home, a key file), `normal` otherwise. The row keeps the redacted input,
 * which is what the owner is shown, so that is what the policy reads.
 *
 * A write grant (s-sbx-2) is a write outside the agent home by definition: it is `high`, whatever the
 * policy says about the tool it came from.
 */
export const riskOf = (
  row: {
    kind?: string;
    tool: string | null;
    input_redacted: string | null;
    worktree_path: string | null;
  },
  root: string,
): "normal" | "high" => {
  if (row.kind === "write_grant" || row.kind === "host_exec") return "high";
  let input: unknown;
  try {
    input = row.input_redacted === null ? null : JSON.parse(row.input_redacted);
  } catch {
    return "normal";
  }
  const scope: Scope = { root, cwd: row.worktree_path ?? root, home: homedir() };
  return decide(row.tool ?? "", input, scope).decision === "deny" ? "high" : "normal";
};

/**
 * The real path of the directory a task runs in: the agent home, or `cwd` inside it (absolute, or
 * relative to the home). A directory that does not exist or lies outside the home is refused.
 */
export const taskDirectory = (root: string, cwd: string | undefined): { cwd: string } | { refused: string } => {
  const home = realpathSync(root);
  let real: string;
  try {
    real = realpathSync(resolve(home, cwd ?? "."));
  } catch {
    return { refused: `cwd ${cwd} is not a directory; it must be a directory inside your run directory ${home}` };
  }
  if (!inside(real, home)) return { refused: `cwd ${cwd} is outside your run directory ${home}` };
  if (!statSync(real).isDirectory()) return { refused: `cwd ${cwd} is not a directory; it must be a directory inside your run directory ${home}` };
  return { cwd: real };
};

/** Each result closes only its own call in this session (evo-0b), even when tools finish out of order. */
export async function openToolCalls(tx: SqliteExecutor, taskId: string, firstOpen?: number) {
  const events = await tx.all<{
    seq: number; kind: string; id: string | null; tool: string | null; question: string | null; options: string | null;
  }>(`SELECT seq, kind, json_extract(payload, CASE kind WHEN 'tool_use' THEN '$.id' ELSE '$.toolUseId' END) AS id,
             json_extract(payload, '$.tool') AS tool, json_extract(payload, '$.input.question') AS question,
             json_extract(payload, '$.input.options') AS options
        FROM ha_task_events WHERE task = ? AND late = 0 AND kind IN ('tool_use','tool_result')
         AND seq >= COALESCE(?, (SELECT MAX(seq) + 1 FROM ha_task_events WHERE task = ? AND late = 0 AND kind = 'init'), 1)
       ORDER BY seq`, taskId, firstOpen ?? null, taskId);
  const open: typeof events = [];
  let closed: (typeof events)[number] | undefined;
  for (const event of events) {
    closed = undefined;
    if (event.kind === "tool_use") open.push(event);
    else if (typeof event.id === "string" && event.id !== "") {
      const index = open.findIndex((call) => call.id === event.id);
      if (index >= 0 && index === open.findLastIndex((call) => call.id === event.id)) closed = open.splice(index, 1)[0];
    }
  }
  return { open, closed };
}

/** The next `seq` of a task's event log: sequence is assigned where the event is persisted. */
export const nextSeq = async (transaction: SqliteExecutor, taskId: string): Promise<number> =>
  ((await transaction.get<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM ha_task_events WHERE task = ?", taskId))
    ?.seq ?? 0) + 1;

/**
 * s-silent-1's invariant, asserted wherever a new event reaches a task: a row that already sits in
 * a state its owner must have heard about — ended `failed` or `completed`, or parked in
 * `needs_attention` — carries a notification; one missing is a bug in the flow that wrote the
 * state. `cancelled` is the owner's own stop, the one end that notifies nobody (task-completion.ts).
 * Thrown in tests, where it fails the run; logged in production, where the arriving event still
 * belongs in the task's history.
 */
export const assertNotified = async (
  transaction: SqliteExecutor,
  taskId: string,
  state: TaskState,
): Promise<void> => {
  if (state !== "failed" && state !== "completed" && state !== "needs_attention") return;
  const heard = await transaction.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM ha_notifications WHERE task = ?",
    taskId,
  );
  if ((heard?.count ?? 0) > 0) return;
  const bug = `task ${taskId} is ${state} with no notification: its owner heard nothing (s-silent-1)`;
  if (process.env.NODE_ENV === "test") throw new Error(bug);
  console.error(bug);
};

export const evidenceOf = (event: TaskEvent): string => {
  switch (event.type) {
    case "init":
      return `executor session ${event.sessionId}`;
    case "progress":
    case "finding":
      return event.text;
    case "tool_use":
      return `tool ${event.tool}`;
    case "tool_result":
      return event.text;
    case "approval_request":
      return `approval requested: ${event.tool}`;
    // k-ctltools-1: a web call the gateway serves itself; the tool name is the evidence.
    case "host_call":
      return `host call: ${event.tool}`;
    case "question":
      return `question asked: ${event.question}`;
    case "grant":
      return event.outcome === "refused"
        ? `write refused: ${event.path} (${event.reason ?? "never grantable"})`
        : `write grant retried: ${event.path}`;
    case "verdict":
      return `policy ${event.verdict}: ${event.tool}`;
    case "result":
      return event.ok ? event.text : `failed: ${event.text}`;
  }
};

/** The state an event moves the task to; `undefined` keeps it. */
export const stateAfter = (state: TaskState, event: TaskEvent): TaskState | undefined => {
  // A result is the end of the task, not of one turn: the executor keeps its session open, but a
  // task that answered is done and a steer after it is a conflict.
  // A resumed session's init is the executor accepting the task again: `recovering` is where a
  // restart left the task, not where it lives.
  if (event.type === "init") return state === "starting" || state === "recovering" ? "running" : undefined;
  if (event.type !== "result") return undefined;
  // A cancelling task's final result confirms the cancel; the executor reports it as a failure.
  if (state === "cancel_requested") return "cancelled";
  return event.ok ? "completed" : "failed";
};
