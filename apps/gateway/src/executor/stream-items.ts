// k-execstream-1: the one read-only projection of a task's tool calls. `ha_task_events` holds each
// backend's events as the executor seam shapes them (`executor/types.ts`: pi, Claude Code and, through
// `acpTaskEvent` in `executor/acp.ts`, an ACP guest); this module turns those rows into ordered
// `ToolStreamItem`s for the page to inspect. It writes nothing, and nothing it returns reaches a prompt or
// the controller's history (K1-K2): it is for the owner's eyes.
//
// Callers: `channels/page/task-stream.ts` (`readTaskStream`).
// Seams a test replaces: the database (an in-memory one), the env secret values and the clock.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { scrubSecrets } from "../agent/memory";
import { TERMINAL_STATES } from "../agent/task-model";
import type { TaskState } from "../types";
import { inspectPendingTool, toolCalls, parse, type Parsed, type PendingToolFact, type StoredEvent } from "./stall-probe";

export type { StoredEvent } from "./stall-probe";

/** One normalized entry of a task's tool stream. */
export type ToolStreamItem = {
  id: string;
  seq: number;
  time: number;
  executor: string;
  kind: "tool" | "host_call" | "approval" | "finding" | "result";
  tool?: string;
  summary: string;
  isError?: boolean;
  durationMs?: number;
  status: "running" | "done" | "error" | "waiting";
};

/** What the projection needs of the task: its state, its backend and the ids of its pending requests. */
export type StreamTask = { id: string; state: TaskState; executor: string; openRequests: readonly string[] };

/** The longest summary an item carries, in characters, after scrubbing; the cut ends with an ellipsis. */
export const SUMMARY_CAP = 160;

/** The input fields that name what a call does, tried in this order before the whole input as JSON. */
const NAMING_FIELDS = ["command", "file_path", "path", "query", "url", "pattern", "name"] as const;

/** Runs of whitespace (newlines included) that a one-line summary folds into one space. */
const WHITESPACE = /\s+/g;

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** One line for the page: secrets scrubbed from the whole text first, then folded and cut (D7, D13). */
export const summaryOf = (value: unknown, envValues: readonly string[]): string => {
  const raw = typeof value === "string" ? value : JSON.stringify(value ?? "") ?? "";
  const line = scrubSecrets(raw, envValues).replace(WHITESPACE, " ").trim();
  return line.length <= SUMMARY_CAP ? line : `${line.slice(0, SUMMARY_CAP - 1)}…`;
};

/** What a call's input names: its first naming field, else the whole input. */
const inputLine = (input: unknown): unknown => {
  if (typeof input !== "object" || input === null) return input;
  const fields: Record<string, unknown> = { ...input };
  const named = NAMING_FIELDS.map((key) => fields[key]).find((value) => typeof value === "string" && value !== "");
  return named ?? input;
};

/**
 * The task's stream, oldest first. A call still open is `waiting` while the task waits on the owner (an
 * open request), `running` while the task runs, and `error` once the task ended without its result. A
 * duration is the executor's own (`durationMs`, d-pierr-1), else the time between the two rows.
 */
export function projectTaskStream(task: StreamTask, rows: readonly StoredEvent[], envValues: readonly string[] = []): ToolStreamItem[] {
  const ended = TERMINAL_STATES.includes(task.state);
  const waiting = task.openRequests.length > 0;
  const base = (event: Parsed) => ({ seq: event.seq, time: event.at, executor: task.executor });
  const calls = toolCalls(rows).map((call): ToolStreamItem => {
    const end = call.end;
    const input = call.use.body.input;
    const summary = summaryOf(inputLine(input), envValues);
    if (end === undefined) {
      return { ...base(call.use), id: call.id, kind: call.kind, tool: call.tool, summary, status: ended ? "error" : waiting ? "waiting" : "running" };
    }
    const isError = end.body.isError === true;
    const own = end.body.durationMs;
    const durationMs = typeof own === "number" && Number.isFinite(own) && own >= 0 ? own : end.at - call.use.at;
    return {
      ...base(call.use), id: call.id, kind: call.kind, tool: call.tool, summary,
      ...(call.kind === "tool" && end.body.isError !== undefined ? { isError } : {}),
      durationMs, status: isError ? "error" : "done",
    };
  });
  const others = rows.flatMap((row): ToolStreamItem[] => {
    const event = parse(row);
    if (event === undefined) return [];
    const { body } = event;
    if (event.kind === "approval_request" || event.kind === "question") {
      const id = text(body.requestId) ?? `seq-${event.seq}`;
      const tool = event.kind === "question" ? "question" : text(body.tool) ?? "approval";
      const summary = summaryOf(event.kind === "question" ? body.question : inputLine(body.input), envValues);
      return [{ ...base(event), id, kind: "approval", tool, summary, status: task.openRequests.includes(id) ? "waiting" : "done" }];
    }
    if (event.kind === "finding") return [{ ...base(event), id: `seq-${event.seq}`, kind: "finding", summary: summaryOf(body.text, envValues), status: "done" }];
    if (event.kind === "result") {
      const ok = body.ok === true;
      return [{ ...base(event), id: `seq-${event.seq}`, kind: "result", summary: summaryOf(body.text, envValues), isError: !ok, status: ok ? "done" : "error" }];
    }
    return [];
  });
  return [...calls, ...others].sort((a, b) => a.seq - b.seq);
}

/** The kinds the projection and the probe read; every other row (progress, verdicts, steers) stays in the database. */
export const STREAM_KINDS = ["tool_use", "tool_result", "host_call", "approval_request", "question", "finding", "result"] as const;

/** The rows of one task that the stream reads, oldest first. */
export const readStreamEvents = (database: SqliteDatabase, taskId: string): Promise<StoredEvent[]> =>
  database.all<StoredEvent>(
    `SELECT seq, kind, payload, created_at FROM ha_task_events
      WHERE task = ? AND kind IN (${STREAM_KINDS.map(() => "?").join(", ")}) ORDER BY seq`,
    taskId,
    ...STREAM_KINDS,
  );

/** A task's stream as the page reads it; undefined for an unknown task. */
export type TaskStream = { task: StreamTask; items: ToolStreamItem[]; pendingTool?: PendingToolFact };

/**
 * Read one task's stream: its row, its pending requests and its events. `pendingTool` is the newest call
 * still open, with how long it has been open, while the task has not ended.
 */
export async function readTaskStream(
  database: SqliteDatabase,
  taskId: string,
  options: { envValues?: readonly string[]; now?: () => number } = {},
): Promise<TaskStream | undefined> {
  const row = await database.get<{ id: string; state: TaskState; executor: string }>(
    "SELECT id, state, executor FROM ha_tasks WHERE id = ?",
    taskId,
  );
  if (row === undefined) return undefined;
  const requests = await database.all<{ id: string }>(
    "SELECT id FROM ha_requests WHERE task = ? AND status = 'pending'",
    taskId,
  );
  const task: StreamTask = { ...row, openRequests: requests.map((request) => request.id) };
  const rows = await readStreamEvents(database, taskId);
  const items = projectTaskStream(task, rows, options.envValues ?? []);
  const pending = TERMINAL_STATES.includes(task.state) ? undefined : inspectPendingTool(rows, (options.now ?? Date.now)(), 0);
  return { task, items, ...(pending === undefined ? {} : { pendingTool: pending }) };
}
