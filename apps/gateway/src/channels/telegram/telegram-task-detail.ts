// Executor task detail for Telegram, called by `telegram-task-buttons.ts` (k-chan-2).
// Progress and result texts leave this module, and, when the caller asks with its secret values,
// the last tool calls as `readTaskStream` projects them: one scrubbed, cut line per call (K12,
// k-tg-cards-1). Raw tool inputs, tool results and approval payloads stay in the database.
// Seams a test replaces: the database (an in-memory one), the env secret values and the clock.
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { readTaskStream } from "../../executor/stream-items";
import { CARD_UI_LINES } from "./telegram-card-lines";
import type { TaskEvent } from "../../executor/types";
import { hhmm } from "./telegram-commands";
import { CARD_LINES, DETAIL_LINES } from "./telegram-lines";
import type { TaskState } from "../../types";
import type { Lang } from "../../voice/host-lines";
import { splitFileLines } from "../../agent/deliverables";

export type TaskDetail = {
  id: string;
  objective: string;
  project: string;
  executor: string;
  state: TaskState;
  startedAt: number;
  endedAt?: number;
  steps: { total: number; byTool: [string, number][] };
  steers: number;
  approvals: { asked: number; allowed: number; denied: number };
  progress: { at: number; text: string }[];
  result?: { ok: boolean; text: string; costUsd: number };
  files: string[];
  /** The last tool calls and the call still open (k-tg-cards-1); every summary is already scrubbed. */
  stream?: {
    items: readonly { kind: string; status: string; name: string; summary: string }[];
    pendingTool?: { name: string; silentMs: number; stale: boolean };
  };
};

/** The tool calls the detail shows, newest last. */
const STREAM_ITEMS = 8;
/** An open call this old is a stall the detail names; the cards' silence line uses the same 3 minutes. */
const STALL_AFTER_MS = 3 * 60_000;
/** One tool line's summary cut, in characters, so eight lines stay short on a phone. */
const TOOL_LINE_MAX = 120;
/** The mark of a call by its stream status: done, error, or still open (running or waiting). */
const STATUS_MARK: Record<string, string> = { done: "✓", error: "✗" };

type TaskRow = {
  id: string;
  objective: string;
  project: string;
  executor: string;
  state: TaskState;
  created_at: number;
};

/**
 * The detail of one task. With `options` (the Telegram buttons always pass them) the stream of
 * its tool calls is read too, scrubbed of `envValues`; without them no tool input leaves.
 */
export async function readTaskDetail(
  database: SqliteDatabase,
  taskId: string,
  options?: { envValues?: () => readonly string[]; now?: () => number },
): Promise<TaskDetail | undefined> {
  const row = await database.get<TaskRow>(
    "SELECT id, objective, project, executor, state, created_at FROM ha_tasks WHERE id = ?",
    taskId,
  );
  if (row === undefined) return undefined;
  const events = await database.all<{ kind: string; payload: string; created_at: number }>(
    "SELECT kind, payload, created_at FROM ha_task_events WHERE task = ? AND late = 0 ORDER BY seq",
    taskId,
  );
  const tools = new Map<string, number>();
  const progress: TaskDetail["progress"] = [];
  let total = 0;
  let steers = 0;
  let result: TaskDetail["result"];
  let endedAt: number | undefined;
  for (const event of events) {
    if (event.kind === "steer") steers += 1;
    if (event.kind === "tool_use") {
      const payload = JSON.parse(event.payload) as Extract<TaskEvent, { type: "tool_use" }>;
      total += 1;
      tools.set(payload.tool, (tools.get(payload.tool) ?? 0) + 1);
    }
    if (event.kind === "progress") {
      const payload = JSON.parse(event.payload) as Extract<TaskEvent, { type: "progress" }>;
      progress.push({ at: event.created_at, text: payload.text });
    }
    if (event.kind === "result") {
      const payload = JSON.parse(event.payload) as Extract<TaskEvent, { type: "result" }>;
      result = { ok: payload.ok, text: payload.text, costUsd: payload.costUsd };
      endedAt = event.created_at;
    }
  }
  const counts = await database.all<{ status: string; count: number }>(
    "SELECT status, COUNT(*) AS count FROM ha_requests WHERE task = ? GROUP BY status",
    taskId,
  );
  const countOf = (status: string): number => counts.find((row) => row.status === status)?.count ?? 0;
  const now = options?.now ?? (() => Date.now());
  const read = options === undefined
    ? undefined
    : await readTaskStream(database, taskId, { envValues: options.envValues?.() ?? [], now });
  const stream: TaskDetail["stream"] = read === undefined ? undefined : {
    items: read.items
      .filter((item) => item.kind === "tool" || item.kind === "host_call")
      .slice(-STREAM_ITEMS)
      .map((item) => ({ kind: item.kind, status: item.status, name: item.tool ?? item.kind, summary: item.summary })),
    ...(read.pendingTool === undefined ? {} : {
      pendingTool: { name: read.pendingTool.tool, silentMs: read.pendingTool.elapsedMs, stale: read.pendingTool.elapsedMs >= STALL_AFTER_MS },
    }),
  };
  return {
    id: row.id,
    objective: row.objective,
    project: row.project,
    executor: row.executor,
    state: row.state,
    startedAt: row.created_at,
    ...(endedAt === undefined ? {} : { endedAt }),
    steps: {
      total,
      byTool: [...tools.entries()].sort((left, right) => right[1] - left[1]).slice(0, 6),
    },
    steers,
    approvals: {
      asked: counts.reduce((sum, row) => sum + row.count, 0),
      allowed: countOf("approved"),
      denied: countOf("denied"),
    },
    progress: progress.slice(-15),
    ...(result === undefined ? {} : { result }),
    files: result === undefined ? [] : splitFileLines(result.text).paths,
    ...(stream === undefined ? {} : { stream }),
  };
}

export function detailText(
  detail: TaskDetail,
  nowMs: number,
  timeZone: string,
  lang: Lang,
): string {
  const labels = DETAIL_LINES[lang];
  const lines = [
    `${CARD_LINES[lang][detail.state]} · ${detail.id}`,
    detail.objective.split("\n")[0]!.slice(0, 200),
    `${labels.project} ${detail.project} · ${labels.executor} ${detail.executor}`,
  ];
  const minutes = detail.endedAt === undefined
    ? Math.floor((nowMs - detail.startedAt) / 60_000)
    : Math.round((detail.endedAt - detail.startedAt) / 60_000);
  lines.push(`${labels.started} ${hhmm(detail.startedAt, timeZone)} · ${minutes} ${labels.minutes}`);
  const byTool = detail.steps.byTool.map(([tool, count]) => `${tool} ${count}`).join(" · ");
  lines.push(`${labels.steps} ${detail.steps.total}${byTool === "" ? "" : ` (${byTool})`}`);
  if (detail.steers > 0) lines.push(`${labels.steers} ${detail.steers}`);
  if (detail.approvals.asked > 0) {
    lines.push(`${labels.approvals} ${detail.approvals.asked} (${labels.allowed} ${detail.approvals.allowed} / ${labels.denied} ${detail.approvals.denied})`);
  }
  const stream = detail.stream;
  if (stream !== undefined && (stream.items.length > 0 || stream.pendingTool?.stale === true)) {
    const ui = CARD_UI_LINES[lang];
    lines.push(ui.toolsHeading);
    for (const item of stream.items) {
      lines.push(`${STATUS_MARK[item.status] ?? "⋯"} ${item.name}: ${item.summary.slice(0, TOOL_LINE_MAX)}`);
    }
    if (stream.pendingTool?.stale === true) {
      lines.push(ui.stalled(stream.pendingTool.name, String(Math.floor(stream.pendingTool.silentMs / 60_000))));
    }
  }
  if (detail.progress.length > 0) {
    lines.push(labels.progress);
    for (const entry of detail.progress) lines.push(`${hhmm(entry.at, timeZone)} ${entry.text.slice(0, 200)}`);
  }
  if (detail.result !== undefined) {
    lines.push(`${detail.result.ok ? labels.resultOk : labels.resultFailed} · $${detail.result.costUsd.toFixed(2)}`);
    lines.push(splitFileLines(detail.result.text).text.slice(0, 800));
  }
  if (detail.files.length > 0) lines.push(`${labels.files} ${detail.files.join(", ")}`);
  return lines.join("\n").slice(0, 4000);
}
