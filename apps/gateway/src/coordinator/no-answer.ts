// The no-answer move (k-noanswer-1): a wake that was spoken in a voice conversation and that the
// owner did not answer, because the conversation went to standby (`idle`, `left`) or the gateway
// restarted, goes back to `telegram` as a pending row, with a `delivery` row of outcome
// `no_answer`; and the `spoken` fact a later wake input reads from that row. Functions over a
// database handle, no state. Caller: `coordinator/delivery.ts`.

import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import type { WakeSpoken } from "../controller/context";
import { append, type Conv } from "./journal";

export type NoAnswerCause = WakeSpoken["cause"];
const isNoAnswerCause = (value: unknown): value is NoAnswerCause =>
  value === "idle" || value === "left" || value === "restart";

export async function newestStandbySeq(tx: SqliteExecutor, conv: Conv): Promise<number> {
  const row = await tx.get<{ seq: number }>(
    "SELECT COALESCE(MAX(seq), 0) AS seq FROM ha_events WHERE kind = 'standby' AND conv = ?",
    conv,
  );
  return row?.seq ?? 0;
}

export type MoveCandidate = { row: string; wake: number; spoke: number; spokeAt: number };

export async function candidatesAfter(tx: SqliteExecutor, conv: Conv, after: number): Promise<MoveCandidate[]> {
  const rows = await tx.all<{ payload: string }>(
    `SELECT payload FROM ha_events
     WHERE kind = 'delivery' AND conv = ? AND seq > ?
       AND json_extract(payload, '$.outcome') = 'sent'
       AND json_extract(payload, '$.spoke') IS NOT NULL
     ORDER BY seq`,
    conv,
    after,
  );
  const result: MoveCandidate[] = [];
  for (const entry of rows) {
    const data = JSON.parse(entry.payload) as { row?: unknown; wake?: unknown; spoke?: unknown; spoke_at?: unknown };
    if (
      typeof data.row === "string" &&
      typeof data.wake === "number" &&
      typeof data.spoke === "number" &&
      typeof data.spoke_at === "number"
    ) {
      result.push({ row: data.row, wake: data.wake, spoke: data.spoke, spokeAt: data.spoke_at });
    }
  }
  return result;
}

/**
 * Moves sent wake candidates of `conv` to `telegram` when unanswered. Both answers count from the
 * wake's first spoken segment (`spoke`). Owner words count from there, not from the turn's `wake`
 * row: a brain turn starts before its speech, and owner words in that time went to the mouth
 * (k-mind-1). The button does not cut the turn, and the owner ends a conversation with it just as
 * a wake begins, so only a press after the speech began is an answer.
 */
export async function moveCandidates(
  tx: SqliteExecutor,
  conv: Conv,
  candidates: MoveCandidate[],
  cause: NoAnswerCause,
  at: number,
): Promise<number> {
  let moved = 0;
  for (const candidate of candidates) {
    const answered = await tx.get<{ found: number }>(
      `SELECT 1 AS found FROM ha_events
       WHERE conv = ?
         AND ((kind = 'owner_said' AND seq > ?) OR (kind = 'standby' AND json_extract(payload, '$.cause') = 'button' AND seq > ?))
       LIMIT 1`,
      conv,
      candidate.spoke,
      candidate.spoke,
    );
    if (answered !== undefined) continue;
    const already = await tx.get<{ found: number }>(
      "SELECT 1 AS found FROM ha_events WHERE kind = 'delivery' AND json_extract(payload, '$.outcome') = 'no_answer' AND json_extract(payload, '$.row') = ? LIMIT 1",
      candidate.row,
    );
    if (already !== undefined) continue;
    const note = await tx.get<{ status: string; kind: string }>(
      "SELECT status, kind FROM ha_notifications WHERE id = ?",
      candidate.row,
    );
    if (note?.status !== "acknowledged") continue;
    // A voice `think` reply already delivered on its voice channel does not move to `telegram` on
    // ordinary `idle` standby; `left` and `restart` still move it (k-noanswer-1, owner 2026-12-09).
    if (cause === "idle" && note.kind === "think") continue;
    await tx.run(
      "UPDATE ha_notifications SET conv = 'telegram', status = 'pending' WHERE id = ? AND status = 'acknowledged'",
      candidate.row,
    );
    await append(tx, {
      at,
      kind: "delivery",
      conv,
      payload: { row: candidate.row, outcome: "no_answer", spoken_at: candidate.spokeAt, cause },
    });
    moved += 1;
  }
  return moved;
}

export async function spokenOf(database: SqliteDatabase, rowId: string): Promise<WakeSpoken | undefined> {
  const row = await database.get<{ conv: Conv; payload: string }>(
    "SELECT conv, payload FROM ha_events WHERE kind = 'delivery' AND json_extract(payload, '$.outcome') = 'no_answer' AND json_extract(payload, '$.row') = ? ORDER BY seq DESC LIMIT 1",
    rowId,
  );
  if (row === undefined) return undefined;
  const parsed = JSON.parse(row.payload) as { spoken_at?: unknown; cause?: unknown };
  if (typeof parsed.spoken_at !== "number" || !isNoAnswerCause(parsed.cause)) return undefined;
  return { conv: row.conv, at: parsed.spoken_at, cause: parsed.cause };
}

/** After a sent wake, a `left` standby after its first segment or an `idle` standby after its last one moves its row (k-noanswer-1). For `think`, only `left` qualifies so a later `idle` cannot mask an earlier `left`. */
export async function moveIfMissed(
  tx: SqliteExecutor,
  conv: Conv,
  candidate: MoveCandidate,
  ended: number,
  now: () => number,
  rowKind: string,
): Promise<number> {
  const missed =
    rowKind === "think"
      ? await tx.get<{ payload: string }>(
          `SELECT payload FROM ha_events
           WHERE kind = 'standby' AND conv = ?
             AND json_extract(payload, '$.cause') = 'left' AND seq > ?
           ORDER BY seq DESC LIMIT 1`,
          conv,
          candidate.spoke,
        )
      : await tx.get<{ payload: string }>(
          `SELECT payload FROM ha_events
           WHERE kind = 'standby' AND conv = ?
             AND ((json_extract(payload, '$.cause') = 'left' AND seq > ?)
               OR (json_extract(payload, '$.cause') = 'idle' AND seq > ?))
           ORDER BY seq DESC LIMIT 1`,
          conv,
          candidate.spoke,
          ended,
        );
  const cause = missed === undefined ? undefined : (JSON.parse(missed.payload) as { cause?: unknown }).cause;
  if (cause !== "idle" && cause !== "left") return 0;
  return await moveCandidates(tx, conv, [candidate], cause, now());
}
