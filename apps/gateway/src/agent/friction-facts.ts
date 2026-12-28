// Friction facts (k-frictionfacts-1): deterministic counts of where the agent's own work met friction, read
// back from the host's records, and the guard decision rows those counts need. Signals: F1 tool errors
// (`tool_result` with `isError`, d-pierr-1), F2 guard asks and denials (`ha_guard_events`), F3 an identical
// call repeated within one task, F4 a bash command head in 3 or more distinct tasks, F5 long tasks, F6 owner
// steers, F7 approval requests, F9 slow tools (`durationMs`). Provider failures (`turn_failed` rows, a 429, a
// refused connection, a provider 500) live in `ha_events` and task results, which are never read here. One
// uniform rule for every command (K6): the host counts and orders, it never judges or advises (K3).
//
// Callers: ops/dream-turn.ts (the `[friction]` block), ops/friction-note.ts (the F4 note to `self`),
// agent/task-round.ts and controller/brain-tools.ts (guard rows). A test passes a temp database.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { stamp } from "./library-use";

const DAY_MS = 86_400_000;
/** The `[friction]` block of the dream holds at most this many characters. */
export const FRICTION_BLOCK_CAP = 1500;
/** F4: a command head counts once it began bash calls in this many distinct tasks of the window. */
export const F4_MIN_TASKS = 3;
/** F5: a task with this many tool calls is long. */
export const LONG_TASK_CALLS = 50;
/** F5: a task whose events span this long is long. */
export const LONG_TASK_MS = 15 * 60_000;
/** F9: a tool call that ran this long is slow. */
export const SLOW_TOOL_MS = 30_000;
/** A token of a command head is at most this long, so no long key-like run becomes a head. */
const TOKEN_CAP = 24;
/** A guard rule is at most this long. */
const RULE_CAP = 80;
/** Task ids listed per row; the rest are counted. */
const TASKS_SHOWN = 5;
/** Tools whose `input.command` is a shell command. */
const SHELL_TOOLS = new Set(["bash", "Bash", "host_exec"]);
/** Joins the parts of a grouping key; no head, tool name or rule holds a tab. */
const SEP = "\t";

/** A leading `cd <dir> &&` or `cd <dir>;`; it must not match `cd` later in the line or a program named `cdx`. */
const LEADING_CD = /^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/;
/** A leading variable assignment `NAME=value`, dropped so its value never becomes a head; it must not match `=x` or `1A=x`. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** A program name: letters, digits and . _ + -; it must not match a quote, `$`, `=` or an empty name. */
const PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
/** A second token: a flag, a lone `-` or a plain word; it must not match a path, a URL, a quote or `--key=value`. */
const ARGUMENT = /^(?:-{0,2}[A-Za-z0-9][A-Za-z0-9._-]*|-)$/;
/** Where a command ends inside a token: a pipe, a list, a redirect, a subshell or a substitution. */
const OPERATOR = /[|;&<>()`]/;
/** A run of non-space text holding a slash (a path or a URL) inside a guard reason; it must not match plain words. */
const PATH_RUN = /\S*\/\S*/g;
/** A run of digits inside a guard reason (a length, a count); it must not match letters. */
const DIGITS = /\d+/g;

/**
 * The head of a shell command: a leading `cd <dir> &&` (or `;`) and leading variable assignments are dropped,
 * then the program's base name and, when it is a flag or a plain word, the next token. Empty when the first
 * token is not a plain program name. Never more than two tokens of at most 24 characters, so no file
 * content, quoted text or key-like run becomes a head (E2, K12).
 */
export function commandHead(command: string): string {
  let rest = command;
  for (let match = LEADING_CD.exec(rest); match !== null; match = LEADING_CD.exec(rest)) rest = rest.slice(match[0].length);
  const tokens: string[] = [];
  for (const raw of (rest.trimStart().split("\n")[0] ?? "").split(/\s+/)) {
    if (raw === "") continue;
    const cut = raw.search(OPERATOR);
    if (cut > 0) tokens.push(raw.slice(0, cut));
    if (cut !== -1) break;
    tokens.push(raw);
    if (tokens.length > 8) break;
  }
  while (tokens.length > 0 && ASSIGNMENT.test(tokens[0]!)) tokens.shift();
  const program = tokens[0]?.split("/").at(-1) ?? "";
  if (!PROGRAM.test(program) || program.length > TOKEN_CAP) return "";
  const argument = tokens[1];
  return argument !== undefined && argument.length <= TOKEN_CAP && ARGUMENT.test(argument) ? `${program} ${argument}` : program;
}

/** The head of one tool call: the command head of a shell call, else empty. */
const headOf = (tool: string, input: unknown): string => {
  const command = (input as { command?: unknown } | null | undefined)?.command;
  return SHELL_TOOLS.has(tool) && typeof command === "string" ? commandHead(command) : "";
};

/** A guard reason as a rule name: paths and URLs become `<path>`, digits `N`, at most 80 characters. */
export const guardRule = (reason: string): string =>
  reason.replace(PATH_RUN, "<path>").replace(DIGITS, "N").replace(/\s+/g, " ").trim().slice(0, RULE_CAP);

export type GuardDecision = {
  at: number;
  /** Which gate decided: `executor` (a task's gate or reviewer) or `brain` (a turn's own tool call). */
  source: "executor" | "brain";
  decision: "ask" | "deny";
  /** The gate's reason; only its rule name (`guardRule`) is stored. */
  reason: string;
  tool: string;
  /** The call's input; only its command head is stored, never the command or a path. */
  input: unknown;
  task?: string;
};

/** One `ha_guard_events` row; a failure is swallowed, because an observation never fails its caller (E3). */
export async function recordGuardDecision(database: SqliteDatabase, entry: GuardDecision): Promise<void> {
  try {
    await database.run(
      "INSERT INTO ha_guard_events (at, source, decision, rule, head, task) VALUES (?, ?, ?, ?, ?, ?)",
      entry.at, entry.source, entry.decision, guardRule(entry.reason), headOf(entry.tool, entry.input) || entry.tool, entry.task ?? null,
    );
  } catch {
    // E3: the record is lost, the guard's verdict stands as it was.
  }
}

export const SIGNALS = ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F9"] as const;
export type Signal = (typeof SIGNALS)[number];
/** One fact row: `key` is what the row groups by, `count` what it is ordered by, `tasks` sorted ids. */
export type FrictionRow = { signal: Signal; key: string; count: number; tasks: string[]; text: string };

/** Keys sorted, so two inputs that differ only in key order are the same call. */
const stableJson = (value: unknown): string =>
  Array.isArray(value) ? `[${value.map(stableJson).join(",")}]`
  : value !== null && typeof value === "object"
    ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`
    : JSON.stringify(value) ?? "null";

const sorted = (ids: Iterable<string>): string[] => [...new Set(ids)].sort();
const taskList = (ids: readonly string[]): string =>
  ids.length === 0 ? "" : ` (tasks: ${ids.slice(0, TASKS_SHOWN).join(", ")}${ids.length > TASKS_SHOWN ? ` +${ids.length - TASKS_SHOWN} more` : ""})`;
const label = (tool: string, head: string): string => (head === "" ? tool : `${tool} "${head}"`);

type Group = { key: string; name: string; head: string; count: number; tasks: string[]; max: number };
/** Rows counted under one key each; `name` is a tool (F1, F3, F9) or a decision and its rule (F2). */
const grouped = () => {
  const groups = new Map<string, Group>();
  return {
    add(name: string, head: string, task: string | null, value = 0) {
      const key = `${name}${SEP}${head}`;
      const group = groups.get(key) ?? { key, name, head, count: 0, tasks: [], max: 0 };
      group.count += 1;
      if (task !== null) group.tasks.push(task);
      group.max = Math.max(group.max, value);
      groups.set(key, group);
    },
    all: () => [...groups.values()].map((group) => ({ ...group, tasks: sorted(group.tasks) })),
  };
};

type EventRow = { task: string; kind: string; payload: string };
type Payload = { id?: unknown; tool?: unknown; input?: unknown; toolUseId?: unknown; isError?: unknown; durationMs?: unknown };

/** Every friction fact of the last `days` before `now`, ordered by signal, then count descending, then key. */
export async function frictionFacts(database: SqliteDatabase, input: { now: number; days: number }): Promise<FrictionRow[]> {
  const since = input.now - input.days * DAY_MS;
  const events = await database.all<EventRow>(
    `SELECT task, kind, payload FROM ha_task_events
      WHERE created_at >= ? AND created_at <= ? AND kind IN ('tool_use', 'tool_result', 'steer', 'approval_request')
      ORDER BY task, seq`,
    since, input.now,
  );
  const uses = new Map<string, { tool: string; head: string }>();
  const errors = grouped();
  const slow = grouped();
  const repeats = grouped();
  const heads = new Map<string, Set<string>>();
  const calls = new Map<string, Map<string, { tool: string; head: string; count: number }>>();
  const steers: string[] = [];
  const approvals: string[] = [];
  for (const event of events) {
    if (event.kind === "steer" || event.kind === "approval_request") {
      (event.kind === "steer" ? steers : approvals).push(event.task);
      continue;
    }
    let payload: Payload;
    try {
      payload = JSON.parse(event.payload) as Payload;
    } catch {
      continue; // D11: a row this reader cannot parse is left out, never a throw into the dream.
    }
    if (event.kind === "tool_use") {
      const tool = typeof payload.tool === "string" ? payload.tool : "unknown";
      const head = headOf(tool, payload.input);
      uses.set(`${event.task}${SEP}${String(payload.id)}`, { tool, head });
      if (head !== "" && tool !== "host_exec") heads.set(head, (heads.get(head) ?? new Set()).add(event.task));
      const perTask = calls.get(event.task) ?? new Map<string, { tool: string; head: string; count: number }>();
      const call = `${tool}${SEP}${stableJson(payload.input ?? null)}`;
      perTask.set(call, { tool, head, count: (perTask.get(call)?.count ?? 0) + 1 });
      calls.set(event.task, perTask);
      continue;
    }
    const use = uses.get(`${event.task}${SEP}${String(payload.toolUseId)}`) ?? { tool: "unknown", head: "" };
    if (payload.isError === true) errors.add(use.tool, use.head, event.task);
    if (typeof payload.durationMs === "number" && payload.durationMs >= SLOW_TOOL_MS) slow.add(use.tool, use.head, event.task, payload.durationMs);
  }
  for (const [task, perTask] of calls) {
    for (const call of perTask.values()) if (call.count >= 2) repeats.add(call.tool, call.head, task);
  }
  const guards = grouped();
  for (const row of await database.all<{ decision: string; rule: string; head: string; task: string | null }>(
    "SELECT decision, rule, head, task FROM ha_guard_events WHERE at >= ? AND at <= ?", since, input.now,
  )) guards.add(`${row.decision}${SEP}${row.rule}`, row.head, row.task);
  const tasks = await database.all<{ id: string; state: string; created_at: number; calls: number; last_at: number | null }>(
    `SELECT t.id, t.state, t.created_at, COALESCE(SUM(e.kind = 'tool_use'), 0) AS calls, MAX(e.created_at) AS last_at
       FROM ha_tasks t LEFT JOIN ha_task_events e ON e.task = t.id
      WHERE t.created_at >= ? AND t.created_at <= ? GROUP BY t.id`,
    since, input.now,
  );
  const minutes = (task: { created_at: number; last_at: number | null }) => ((task.last_at ?? task.created_at) - task.created_at) / 60_000;
  const rows: FrictionRow[] = [
    ...errors.all().map((group): FrictionRow => ({
      signal: "F1", key: group.key, count: group.count, tasks: group.tasks,
      text: `F1 tool error: ${label(group.name, group.head)} x${group.count}${taskList(group.tasks)}`,
    })),
    ...guards.all().map((group): FrictionRow => {
      const [decision, rule] = group.name.split(SEP);
      return {
        signal: "F2", key: group.key, count: group.count, tasks: group.tasks,
        text: `F2 guard ${decision}: "${group.head}" by rule "${rule}" x${group.count}${taskList(group.tasks)}`,
      };
    }),
    ...repeats.all().map((group): FrictionRow => ({
      signal: "F3", key: group.key, count: group.tasks.length, tasks: group.tasks,
      text: `F3 identical call repeated within a task: ${label(group.name, group.head)} in ${group.tasks.length} tasks${taskList(group.tasks)}`,
    })),
    ...[...heads].filter(([, ids]) => ids.size >= F4_MIN_TASKS).map(([head, ids]): FrictionRow => {
      const list = sorted(ids);
      return { signal: "F4", key: head, count: list.length, tasks: list, text: `F4 command head "${head}" in ${list.length} distinct tasks${taskList(list)}` };
    }),
    ...tasks.filter((task) => task.calls >= LONG_TASK_CALLS || minutes(task) * 60_000 >= LONG_TASK_MS).map((task): FrictionRow => ({
      signal: "F5", key: task.id, count: task.calls, tasks: [task.id],
      text: `F5 long task ${task.id}: ${task.calls} tool calls, ${Math.round(minutes(task))} min, state ${task.state}`,
    })),
    ...(steers.length === 0 ? [] : [{
      signal: "F6" as const, key: "steer", count: steers.length, tasks: sorted(steers),
      text: `F6 owner steers: ${steers.length}${taskList(sorted(steers))}`,
    }]),
    ...(approvals.length === 0 ? [] : [{
      signal: "F7" as const, key: "approval_request", count: approvals.length, tasks: sorted(approvals),
      text: `F7 approval requests: ${approvals.length}${taskList(sorted(approvals))}`,
    }]),
    ...slow.all().map((group): FrictionRow => ({
      signal: "F9", key: group.key, count: group.count, tasks: group.tasks,
      text: `F9 slow tool (${SLOW_TOOL_MS / 1000} s or more): ${label(group.name, group.head)} x${group.count}, longest ${Math.round(group.max / 1000)} s${taskList(group.tasks)}`,
    })),
  ];
  return rows.sort((a, b) => SIGNALS.indexOf(a.signal) - SIGNALS.indexOf(b.signal) || b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The header, then whole lines up to `cap` characters; a cut ends with `N more rows`. */
export function capRows(header: string, lines: readonly string[], cap: number): string {
  const kept = [header];
  let used = header.length;
  for (const [index, line] of lines.entries()) {
    const tail = `${lines.length - index} more rows`;
    const last = index === lines.length - 1;
    if (used + 1 + line.length > cap || (!last && used + 1 + line.length + 1 + tail.length > cap)) return [...kept, tail].join("\n");
    kept.push(line);
    used += 1 + line.length;
  }
  return kept.join("\n");
}

/** The dream's `[friction]` block, at most 1500 characters; empty when no signal has a row. */
export async function frictionBlock(database: SqliteDatabase, input: { now: number; days: number; timeZone: string }): Promise<string> {
  const rows = await frictionFacts(database, input);
  if (rows.length === 0) return "";
  return capRows(
    `[friction] The host's counts over the last ${input.days} days (since ${stamp(input.now - input.days * DAY_MS, input.timeZone)}), from task tool calls, guard decisions and task events; provider errors (quota, connection, server) are not counted:`,
    rows.map((row) => row.text),
    FRICTION_BLOCK_CAP,
  );
}
