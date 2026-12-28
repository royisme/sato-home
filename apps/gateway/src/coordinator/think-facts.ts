// Read-only journal facts for `think:<ownerSeq>` wake events (k-mind-1, owner 2026-12-09):
// resolves the mouth's reply from the originating `owner_said` conversation (even after the row moved
// to telegram) and reports the single newest committed `sent` model-generated wake in the same voice
// conversation whose launch sequence follows the source owner row (`ownerSeq < wakeSeq`).
// Pure queries over a database handle, no state. Caller: `coordinator/delivery.ts`.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { isSilentReply, saidText, type Conv } from "./journal";

export type ThinkMouthFact = { text: string; cut: boolean; note?: string };
export type ThinkLaterWakeFact = { conv: Conv; wakeSeq: number; at: number };
export type ThinkFacts = {
  /** Timestamp of the originating `owner_said` row when verified. */
  ownerAt?: number;
  /** The mouth's reply to `ownerSeq` in its originating conversation. */
  mouth?: ThinkMouthFact;
  /** Newest committed `sent` model wake in the same voice conversation started after `ownerSeq` with an unambiguous spoken brain reply. */
  laterWake?: ThinkLaterWakeFact;
};

const DECIMAL_POS_INT = /^[1-9]\d*$/;
const isVoiceConv = (conv: Conv): boolean => conv === "device" || conv === "page";

function parseOwnerSeq(taskId: string): number | undefined {
  if (!taskId.startsWith("think:")) return undefined;
  const raw = taskId.slice("think:".length);
  if (!DECIMAL_POS_INT.test(raw)) return undefined;
  const seq = Number(raw);
  return Number.isSafeInteger(seq) ? seq : undefined;
}

/**
 * Looks up factual context for a `think:<ownerSeq>` notification from committed journal rows:
 * - Verifies the source `owner_said` row (requiring a non-null `conv`); if absent or unverified,
 *   returns `{}` so notification text and time fall back untouched without matching orphan rows.
 * - Reads the newest `mind = 'mouth'` reply in that originating conversation.
 * - For voice wakes staying on their originating voice conversation, finds the newest committed
 *   `sent` model wake (`wake.seq > ownerSeq`, excluding verbatim `literal: true` note passes) whose
 *   associated `brain` reply rows unambiguously yield a non-empty, non-`[SILENT]` reply.
 */
export async function readThinkFacts(
  database: SqliteDatabase,
  taskId: string,
  targetConv: Conv,
): Promise<ThinkFacts> {
  const ownerSeq = parseOwnerSeq(taskId);
  if (ownerSeq === undefined) return {};

  const owner = await database.get<{ conv: Conv | null; at: number }>(
    "SELECT conv, at FROM ha_events WHERE seq = ? AND kind = 'owner_said' LIMIT 1",
    ownerSeq,
  );
  if (owner === undefined || typeof owner.conv !== "string") return {};
  const sourceConv = owner.conv;

  const said = await database.get<{ payload: string }>(
    `SELECT payload FROM ha_events
      WHERE kind = 'agent_said'
        AND conv = ?
        AND seq > ?
        AND json_extract(payload, '$.reply_to') = ?
        AND json_extract(payload, '$.mind') = 'mouth'
      ORDER BY seq DESC
      LIMIT 1`,
    sourceConv,
    ownerSeq,
    ownerSeq,
  );
  const payload = said === undefined ? undefined : (JSON.parse(said.payload) as Record<string, unknown>);
  const text = payload === undefined ? "" : saidText({ kind: "agent_said", payload });
  const mouth: ThinkMouthFact | undefined =
    payload === undefined || (isSilentReply(text) && typeof payload.note !== "string")
      ? undefined
      : {
          text,
          cut: payload.interrupted === true,
          ...(typeof payload.note === "string" ? { note: payload.note } : {}),
        };

  let laterWake: ThinkLaterWakeFact | undefined;
  if (targetConv === sourceConv && isVoiceConv(sourceConv)) {
    const wakes = await database.all<{ wake_seq: number; wake_at: number }>(
      `SELECT w.seq AS wake_seq, w.at AS wake_at
         FROM ha_events AS w
        WHERE w.kind = 'wake'
          AND w.conv = ?
          AND w.seq > ?
          AND COALESCE(json_extract(w.payload, '$.literal'), 0) != 1
          AND EXISTS (
            SELECT 1 FROM ha_events AS d
             WHERE d.kind = 'delivery'
               AND d.conv = ?
               AND d.seq > w.seq
               AND json_extract(d.payload, '$.outcome') = 'sent'
               AND json_extract(d.payload, '$.wake') = w.seq
          )
        ORDER BY w.seq DESC`,
      sourceConv,
      ownerSeq,
      sourceConv,
    );
    for (const wake of wakes) {
      const replies = await database.all<{ payload: string }>(
        `SELECT payload FROM ha_events
          WHERE kind = 'agent_said'
            AND conv = ?
            AND seq > ?
            AND json_extract(payload, '$.reply_to') = ?
            AND json_extract(payload, '$.mind') = 'brain'
          ORDER BY seq ASC`,
        sourceConv,
        wake.wake_seq,
        wake.wake_seq,
      );
      if (replies.length === 0) continue;
      const texts = replies.map((entry) => saidText({ kind: "agent_said", payload: JSON.parse(entry.payload) as Record<string, unknown> }));
      // Skip any wake with silent, empty, or conflicting brain reply rows rather than guessing.
      if (texts.some((replyText) => isSilentReply(replyText))) continue;
      if (new Set(texts).size !== 1) continue;
      laterWake = { conv: sourceConv, wakeSeq: wake.wake_seq, at: wake.wake_at };
      break;
    }
  }

  return {
    ownerAt: owner.at,
    ...(mouth === undefined ? {} : { mouth }),
    ...(laterWake === undefined ? {} : { laterWake }),
  };
}
