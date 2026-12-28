// k-execstream-1: the pending-tool probe (K10). When an executor or an ACP guest goes silent in the middle
// of a tool call and sends no protocol callback, the only honest fact the host holds is the event log: a
// call that began and never ended. `inspectPendingTool` names the newest such call and how long it has
// been open, so a silence report says which call went quiet instead of only "silent". It approves nothing
// and claims no progress (K9). The pairing of calls with their ends lives here too, because the tool
// stream (`executor/stream-items.ts`) shows the same calls.
//
// Callers: `agent/run-task.ts` (the stall watchdog's ask and stop) and `executor/stream-items.ts`.
// Seams: the rows and the clock are arguments.

/** One row of `ha_task_events` as the probe and the stream read it. */
export type StoredEvent = { seq: number; kind: string; payload: string; created_at: number };

/** A parsed event: the row's time and seq beside the payload's own fields, or undefined for a malformed row. */
export type Parsed = { seq: number; at: number; kind: string; body: Record<string, unknown> };

export const parse = (row: StoredEvent): Parsed | undefined => {
  try {
    const body: unknown = JSON.parse(row.payload);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
    return { seq: row.seq, at: row.created_at, kind: row.kind, body: { ...body } };
  } catch {
    // A row written by an older or broken writer is left out of the view, never thrown to the page (D11).
    return undefined;
  }
};

const idOf = (value: unknown, seq: number): string => (typeof value === "string" ? value : `seq-${seq}`);

/** A tool call and its end, when it has one: the seam's `tool_use` / `tool_result` pair, or a host call. */
export type Call = { id: string; tool: string; kind: "tool" | "host_call"; use: Parsed; end?: Parsed };

/**
 * Every tool call of the rows in order, each with its end. A `tool_use` ends at the `tool_result` of its
 * id; a `host_call` (answered inside the round of the tool call that made it, `agent/task-round.ts`)
 * ends at the next `tool_result` of any id, because its request id is not a tool call's id.
 */
export function toolCalls(rows: readonly StoredEvent[]): Call[] {
  const events = rows.flatMap((row) => parse(row) ?? []);
  const calls: Call[] = [];
  const byId = new Map<string, Call>();
  for (const event of events) {
    if (event.kind === "tool_use") {
      const id = idOf(event.body.id, event.seq);
      const call: Call = { id, tool: typeof event.body.tool === "string" ? event.body.tool : "tool", kind: "tool", use: event };
      calls.push(call);
      byId.set(id, call);
    }
    if (event.kind === "host_call") {
      calls.push({ id: idOf(event.body.requestId, event.seq), tool: typeof event.body.tool === "string" ? event.body.tool : "host_call", kind: "host_call", use: event });
    }
    if (event.kind === "tool_result") {
      const paired = byId.get(typeof event.body.toolUseId === "string" ? event.body.toolUseId : "");
      if (paired !== undefined && paired.end === undefined) paired.end = event;
      for (const call of calls) if (call.kind === "host_call" && call.end === undefined) call.end = event;
    }
  }
  return calls;
}

/** The newest call still open: its id, its tool, when it began and how long it has been open. */
export type PendingToolFact = { toolUseId: string; tool: string; startedAt: number; elapsedMs: number };

/**
 * The newest unclosed `tool_use` or `host_call` of the rows that has been open for at least
 * `thresholdMs` at `now`, or undefined when no call is open that long.
 */
export function inspectPendingTool(rows: readonly StoredEvent[], now: number, thresholdMs: number): PendingToolFact | undefined {
  const open = toolCalls(rows).filter((call) => call.end === undefined);
  const newest = open[open.length - 1];
  if (newest === undefined) return undefined;
  const elapsedMs = now - newest.use.at;
  if (elapsedMs < thresholdMs) return undefined;
  return { toolUseId: newest.id, tool: newest.tool, startedAt: newest.use.at, elapsedMs };
}
