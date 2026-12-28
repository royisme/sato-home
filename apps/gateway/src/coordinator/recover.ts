// Recovery of the owner's unanswered messages (k-coord-1, design 5.5): at gateway start, before the
// Telegram poll starts, every Telegram `owner_said` with no later `agent_said` or `turn_failed` that
// replies to it is given to intake again, oldest first, so a message sent just before a restart is
// still answered. A message with picked identities (`to`, k-bot-1) is answered only when each of them has
// replied or was recorded unavailable (`picked-members.ts`), or the butler answered in their place; only the
// ones left are asked again (evo-0a). A cut reply ends the message's sequence, and so does a failure no
// later reply followed, as `intake.ts` ends it.
//
// The voice rooms get one sentence back (`k-devrecover-1`, `k-lkpage-1`): `run.ts` calls this for
// `telegram` at start with no bound, and `channels/voice/wire.ts` calls it for `device` and `page`
// when a client is first in that room with a started session, with `upToSeq` (the journal's end
// when the gateway started; none for `page` is written before k-lkpage-2). Live, a newer
// sentence on voice replaces the older (`busy.ts:26`), so only the conversation's newest
// `owner_said` is a candidate: a newest row above `upToSeq` was said in this process and has a turn
// of its own, and an `agent_said` or `turn_failed` that replies to that row or anything later means
// the talk moved on, so nothing is handed.
//
// Callers: `wiring/start.ts` (Telegram, and each thread with a live topic, k-tgtopic-1, skipping the page's typed words, k-pagechat-1) and `channels/voice/wire.ts` (`device` and `page`), which pass their
// channel's `retake`. A test passes a temp database.

import type { SqliteDatabase, SqliteValue } from "@earendil-works/pi-durable/storage/sqlite";
import type { ThreadConv } from "./journal";

/** What is left of a recovered message's picks: who to ask (none: the butler) and whether one already replied. */
export type Picked = { to?: string[]; turnRan?: true };

export type UnansweredDeps = {
  /** The conversation whose unanswered messages are retaken: Telegram and each thread with a live Telegram topic at start (k-tgtopic-1), or a voice room once its client is back. */
  conv: "telegram" | "device" | "page" | ThreadConv;
  database: SqliteDatabase;
  /** Only the conversation's newest `owner_said`, and only when its seq is at or below this: said before this process started. */
  upToSeq?: number;
  /** A row whose payload `tag` equals this is not retaken: the page's typed words are the page's to answer (k-pagechat-1). */
  skipTag?: string;
  /** Answers one recovered message on its channel: its turn goes through intake with the row's seq and tag, and `picked` for a message with picks. */
  retake(seq: number, text: string, tag: string | undefined, picked?: Picked): Promise<void>;
  onStage(stage: string, fields?: Record<string, unknown>): void;
};

/** Hands the conversation's unanswered messages to intake, oldest first, and returns how many it handed. */
export async function recoverUnanswered(deps: UnansweredDeps): Promise<number> {
  const { conv, upToSeq, skipTag } = deps;
  const params: SqliteValue[] = [conv];
  // The tag is filtered in the SQL, so the count below is the rows handed and not the rows skipped.
  let skip = "";
  if (skipTag !== undefined) {
    skip = "AND json_extract(said.payload, '$.tag') IS NOT ?";
    params.push(skipTag);
  }
  let bound = "";
  if (upToSeq !== undefined) {
    bound = `AND said.seq = (SELECT MAX(seq) FROM ha_events WHERE conv = ? AND kind = 'owner_said')
        AND said.seq <= ?
        AND NOT EXISTS (
          SELECT 1 FROM ha_events AS reply
           WHERE reply.conv = ? AND reply.kind IN ('agent_said', 'turn_failed')
             AND json_extract(reply.payload, '$.reply_to') >= said.seq
        )`;
    params.push(conv, upToSeq, conv);
  }
  const rows = await deps.database.all<{ seq: number; payload: string }>(
    `SELECT seq, payload FROM ha_events AS said
      WHERE conv = ? AND kind = 'owner_said'
        ${skip}
        ${bound}
        AND (json_extract(said.payload, '$.to') IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM ha_events AS reply
           WHERE reply.conv = ? AND reply.kind IN ('agent_said', 'turn_failed')
             AND json_extract(reply.payload, '$.reply_to') = said.seq
        ))
      ORDER BY seq`,
    ...params,
    conv,
  );
  // Every row's picks are read before the first hand-over, so no turn started here counts as an earlier reply.
  const unanswered: { seq: number; text: string; tag?: string; picked?: Picked }[] = [];
  for (const row of rows) {
    const { text, tag, to } = JSON.parse(row.payload) as { text: string; tag?: string; to?: string[] };
    if (to === undefined) unanswered.push({ seq: row.seq, text, tag });
    else {
      const picked = await leftOf(deps.database, conv, row.seq, to);
      if (picked !== undefined) unanswered.push({ seq: row.seq, text, tag, picked });
    }
  }
  // Handed over in order without waiting: intake queues them so, and the poll starts at once.
  for (const { seq, text, tag, picked } of unanswered) {
    void deps.retake(seq, text, tag, picked).catch((error: unknown) =>
      deps.onStage(`${conv}_retake_failed`, { seq, message: error instanceof Error ? error.message : String(error) }),
    );
  }
  return unanswered.length;
}

/** What is left to answer of the message at `seq` with the picks `to`, or undefined when nothing is. */
async function leftOf(database: SqliteDatabase, conv: UnansweredDeps["conv"], seq: number, to: string[]): Promise<Picked | undefined> {
  const rows = await database.all<{ kind: string; payload: string }>(
    `SELECT kind, payload FROM ha_events
      WHERE conv = ? AND ((kind IN ('agent_said', 'turn_failed') AND json_extract(payload, '$.reply_to') = ?)
        OR (kind = 'member_unavailable' AND json_extract(payload, '$.replyTo') = ?))
      ORDER BY seq`,
    conv,
    seq,
    seq,
  );
  const spoke = new Set<string>();
  const gone = new Set<string>();
  let failed = false;
  for (const row of rows) {
    const payload = JSON.parse(row.payload) as { speaker?: string; interrupted?: boolean; names?: string[] };
    if (row.kind === "member_unavailable") {
      for (const name of payload.names ?? []) gone.add(name);
      continue;
    }
    failed = row.kind === "turn_failed";
    if (failed) continue;
    if (payload.interrupted === true) return undefined;
    spoke.add(payload.speaker ?? "butler");
  }
  if (failed) return undefined;
  const left = to.filter((name) => !spoke.has(name) && !gone.has(name));
  if (left.length > 0) return { to: left, ...(spoke.size > 0 ? { turnRan: true as const } : {}) };
  // No pick is left and nobody replied: all were unavailable, and the butler has not answered yet.
  return spoke.size > 0 ? undefined : {};
}
