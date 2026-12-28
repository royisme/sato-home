// The wake delta (k-wakedelta-1): deterministic counts of what changed since the agent's last reply in
// `self`, and how many of the newest answered timer wakes in `self` ended with no tool call and no
// `post_note`. Read-only SQLite aggregation; the host counts and states, it never judges or advises (K3),
// and it never changes when a wake fires (K1).
//
// Callers: ops/wake.ts (`wakeInput` formats the lines, `wakeJobOf` reads the delta), voice-background.ts
// (the wiring), tests.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { HOST_INPUT } from "../agent/search-index";
import type { Label } from "../coordinator/threads";

/** Timer wakes the streak walk reads at most. */
export const STREAK_WINDOW = 50;
/** Task event kinds that count as a task state change. */
const TASK_CHANGE_KINDS = ["result", "error", "cancelled", "approval_request", "question"] as const;

/** What changed since the newest `agent_said` row of `self`, and the no-action streak of timer wakes. */
export type WakeDelta = {
  /** New owner lines per conversation, host-made inputs left out, sorted by label. */
  ownerLines: { label: string; count: number }[];
  /** New `ha_tasks` rows plus task events of kind result, error, cancelled, approval_request or question. */
  taskChanges: number;
  /** `ha_library_use` rows of op write or remove. */
  libraryWrites: number;
  /** `tool_result` task events with `isError`. */
  toolErrors: number;
  /** `ha_guard_events` rows of decision deny. */
  guardDenials: number;
  /** Newest answered timer wakes in `self` in a row with no tool call and no `post_note`. */
  consecutiveNoAction: number;
};

const count = async (database: SqliteDatabase, sql: string, ...params: (string | number)[]): Promise<number> =>
  (await database.get<{ n: number }>(sql, ...params))?.n ?? 0;

/** Whether one answered timer wake turn acted: a tool call, a `post_note`, or a legacy side effect. */
async function acted(
  database: SqliteDatabase,
  wake: { seq: number; at: number },
  reply: { seq: number; at: number; tool_calls: number | null },
): Promise<boolean> {
  if (reply.tool_calls !== null && reply.tool_calls > 0) return true;
  const notes = await count(
    database,
    "SELECT COUNT(*) AS n FROM ha_events WHERE conv = 'self' AND kind = 'note' AND seq > ? AND seq <= ?",
    wake.seq, reply.seq,
  );
  if (notes > 0) return true;
  if (reply.tool_calls !== null) return false;
  // Legacy rows carry no tool_calls: a library use of this turn, a task created or a wake choice set in it.
  const library = await count(
    database,
    "SELECT COUNT(*) AS n FROM ha_library_use WHERE by = ? OR (by = 'self' AND at >= ? AND at <= ?)",
    `turn:self#${wake.seq}`, wake.at, reply.at,
  );
  if (library > 0) return true;
  const tasks = await count(database, "SELECT COUNT(*) AS n FROM ha_tasks WHERE created_at >= ? AND created_at <= ?", wake.at, reply.at);
  if (tasks > 0) return true;
  return await count(database, "SELECT COUNT(*) AS n FROM ha_wake WHERE set_in = ?", wake.seq) > 0;
}

/** Newest answered timer wakes in `self` in a row with no action; unanswered wakes are skipped. */
async function noActionStreak(database: SqliteDatabase): Promise<number> {
  const wakes = await database.all<{ seq: number; at: number }>(
    `SELECT seq, at FROM ha_events WHERE conv = 'self' AND kind = 'wake' AND json_extract(payload, '$.text') LIKE '[wake]%'
      ORDER BY seq DESC LIMIT ${STREAK_WINDOW}`,
  );
  let streak = 0;
  for (const wake of wakes) {
    // A reply bound to this wake, else the first agent_said of self after it and before the next wake of self.
    const next = await database.get<{ seq: number }>(
      "SELECT seq FROM ha_events WHERE conv = 'self' AND kind = 'wake' AND seq > ? ORDER BY seq LIMIT 1",
      wake.seq,
    );
    const replyColumns = "seq, at, CASE WHEN json_type(payload, '$.tool_calls') IN ('integer', 'real') THEN json_extract(payload, '$.tool_calls') END AS tool_calls";
    const reply = await database.get<{ seq: number; at: number; tool_calls: number | null }>(
      `SELECT ${replyColumns} FROM ha_events WHERE conv = 'self' AND kind = 'agent_said' AND json_extract(payload, '$.reply_to') = ?
        ORDER BY seq LIMIT 1`,
      wake.seq,
    ) ?? await database.get<{ seq: number; at: number; tool_calls: number | null }>(
      `SELECT ${replyColumns} FROM ha_events WHERE conv = 'self' AND kind = 'agent_said' AND seq > ? AND seq < ?
        ORDER BY seq LIMIT 1`,
      wake.seq, next?.seq ?? Number.MAX_SAFE_INTEGER,
    );
    if (reply === undefined) continue;
    if (await acted(database, wake, reply)) break;
    streak += 1;
  }
  return streak;
}

/** The delta since the newest `agent_said` row of `self` (`{ seq: 0, at: 0 }` when there is none). */
export async function readWakeDelta(database: SqliteDatabase, label: Label): Promise<WakeDelta> {
  const base = await database.get<{ seq: number; at: number }>(
    "SELECT seq, at FROM ha_events WHERE conv = 'self' AND kind = 'agent_said' ORDER BY seq DESC LIMIT 1",
  ) ?? { seq: 0, at: 0 };
  const owner = await database.all<{ conv: string; text: unknown }>(
    "SELECT conv, json_extract(payload, '$.text') AS text FROM ha_events WHERE kind = 'owner_said' AND seq > ? AND conv IS NOT NULL",
    base.seq,
  );
  const perConv = new Map<string, number>();
  for (const row of owner) {
    if (typeof row.text === "string" && HOST_INPUT.test(row.text.trim())) continue;
    const name = label(row.conv);
    perConv.set(name, (perConv.get(name) ?? 0) + 1);
  }
  const ownerLines = [...perConv].map(([name, n]) => ({ label: name, count: n }))
    .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  const kinds = TASK_CHANGE_KINDS.map(() => "?").join(", ");
  const taskChanges = await count(database, "SELECT COUNT(*) AS n FROM ha_tasks WHERE created_at > ?", base.at)
    + await count(database, `SELECT COUNT(*) AS n FROM ha_task_events WHERE created_at > ? AND kind IN (${kinds})`, base.at, ...TASK_CHANGE_KINDS);
  const libraryWrites = await count(database, "SELECT COUNT(*) AS n FROM ha_library_use WHERE at > ? AND op IN ('write', 'remove')", base.at);
  const toolErrors = await count(
    database,
    "SELECT COUNT(*) AS n FROM ha_task_events WHERE created_at > ? AND kind = 'tool_result' AND json_extract(payload, '$.isError') = 1",
    base.at,
  );
  const guardDenials = await count(database, "SELECT COUNT(*) AS n FROM ha_guard_events WHERE at > ? AND decision = 'deny'", base.at);
  return { ownerLines, taskChanges, libraryWrites, toolErrors, guardDenials, consecutiveNoAction: await noActionStreak(database) };
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The delta's fact lines: what changed (non-zero counts only, fixed order), then the streak when it is above 0. */
export function wakeDeltaLines(delta: WakeDelta): string[] {
  const parts: string[] = [];
  if (delta.ownerLines.length > 0) {
    parts.push(`owner lines: ${delta.ownerLines.map((row) => `${row.count} in ${row.label}`).join(", ")}`);
  }
  if (delta.taskChanges > 0) parts.push(plural(delta.taskChanges, "task change", "task changes"));
  if (delta.libraryWrites > 0) parts.push(plural(delta.libraryWrites, "library write", "library writes"));
  if (delta.toolErrors > 0) parts.push(plural(delta.toolErrors, "tool error", "tool errors"));
  if (delta.guardDenials > 0) parts.push(plural(delta.guardDenials, "guard denial", "guard denials"));
  const lines = [
    parts.length === 0
      ? "Since your last reply in self: no new owner line, no task change, no library write, no tool error, no guard denial."
      : `Since your last reply in self: ${parts.join("; ")}.`,
  ];
  if (delta.consecutiveNoAction > 0) {
    lines.push(`Recent timer wakes in self with no tool call and no post_note: ${delta.consecutiveNoAction} in a row.`);
  }
  return lines;
}
