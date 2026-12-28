// The chain cap (k-hop-1, the Guards row of `docs/arch/kernel-part-rules-channels-guards.md`): a
// chain is a series of turns that start each other with no owner message or host event between them
// — `self` notes a thread, the thread's turn notes `self` — and nothing stopped it before. rakazo,
// a live multi-bot product, needed the same stop and set `BOT_MESSAGE_MAX_HOPS = 100` ("without it
// two bots could reply to each other forever"), far above any real hand-off, so it stops a runaway
// loop and nothing else. The count lives on the rows that start a turn: an outbox row's `hop`
// (`reach/notify.ts`), a `wake` row's payload (`coordinator/delivery.ts`), a task row's `hop`
// (`agent/tasks.ts`); this module reads it back from the journal, because a turn's tool call names
// its trigger row — `controller/tool-runtime.ts` builds `callId` as `${triggerSeq}:${callNumber}` (a bot's turn adds `bot:<name>:` between them).
//
// Callers: `coordinator/post-note.ts` (the +1 and the refusal of the row that would start the
// 101st turn) and `agent/tasks.ts` (`start` gives the task its turn's count, with no +1). A test
// passes an in-memory database and writes `ha_events` rows.

import type { SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";

/** The most turns one chain may start (rakazo's number): the row that would start the 101st is refused. */
export const CHAIN_CAP = 100;

/** What a refused `post_note` reads: a fact of the store, and what the agent does next is its own. */
export const CHAIN_REFUSAL =
  "refused: 100 turns in a row were started by your notes, with no owner message or host event between them; this note is not queued.";

/**
 * The count of the chain of the turn that made this tool call: the `hop` of the `wake` row that
 * triggered the turn. Every other case is 0 — an `owner_said` trigger, a `wake` row with no count,
 * a row that is not there, a `callId` with no integer before `:` (the old durable conversation) —
 * because those turns begin a chain, and an owner message or a host event always resets it.
 */
export async function chainOf(database: SqliteExecutor, callId: string): Promise<number> {
  const colon = callId.indexOf(":");
  // No integer before the first `:`: the call names no trigger row of the journal.
  if (colon < 1) return 0;
  const seq = Number(callId.slice(0, colon));
  if (!Number.isInteger(seq)) return 0;
  const row = await database.get<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_events WHERE seq = ?",
    seq,
  );
  if (row?.kind !== "wake") return 0;
  // A boundary: the payload is the journal's own JSON; only a positive integer counts.
  const hop = (JSON.parse(row.payload) as { hop?: unknown }).hop;
  return typeof hop === "number" && Number.isInteger(hop) && hop > 0 ? hop : 0;
}
