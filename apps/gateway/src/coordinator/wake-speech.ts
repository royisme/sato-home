// The segment sender of one wake (k-cutwork-1, out of delivery.ts): takes the turn's text as it streams, sends each
// segment to the conversation's channel while it holds the conversation, and says what was played. With two minds a
// cut ends the segment that plays, not the brain turn: the later segments are spoken in their turn. An answer whose
// segment gets no slot is outdated (k-oldanswer-1): from there on nothing of it is spoken, and the brain turn runs to its end.
// Caller: delivery.ts, one sender for each pass.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { DeliveryPort } from "./delivery";
import { settleHeard } from "./heard";
import type { WakeHold, WakeSlot } from "./intake";
import { isSilentReply, SILENT_MARKER, type Conv } from "./journal";

/** The send failure when a wake's channel has lost its port. */
const NO_PORT = "no port";

export type WakeSpeechDeps = {
  database: SqliteDatabase;
  conv: Conv;
  /** The wake's journal row. */
  seq: number;
  /** The conversation has no channel: its text is kept and nothing is sent. */
  kept: boolean;
  port(): DeliveryPort | undefined;
  holdSlot: WakeHold;
  now(): number;
};

/** What the sends of one wake came to; `spoke`, `spokeAt` and `ended` are absent when nothing was sent. */
export type WakeSpeechEnd = {
  full: string;
  cut: boolean;
  /** A segment got no slot, because newer words of the owner wait for the brain (k-oldanswer-1); `cut` is true too. */
  withdrawn: boolean;
  played: string;
  /** The segments the channel took, whole or cut, by their number from 0. */
  delivered: ReadonlySet<number>;
  failure?: Error;
  lostPort: boolean;
  spoke?: number;
  spokeAt?: number;
  ended?: number;
};

export function createWakeSpeech({ database, conv, seq, kept, port, holdSlot, now }: WakeSpeechDeps) {
  let full = "";
  let segment = "";
  let sending = Promise.resolve();
  let failure: Error | undefined;
  let lostPort = false;
  /** The owner cut a segment of this wake (section 2a, "Results"). */
  let cut = false;
  let withdrawn = false;
  /** The brain turn is stopped, the answer is withdrawn, or with one mind its speech was cut: no later segment is spoken. */
  let over = false;
  let spoke: number | undefined;
  let spokeAt: number | undefined;
  let ended: number | undefined;
  /** The segments that played in full, as the turn wrote them, then the part the port reports the owner heard of a cut segment (k-mind-1 item d, d-heardpart-1). */
  let played = "";
  /** The turn's text has ended, so its row is written; and how many segments have not begun. */
  let textEnded = false;
  let queued = 0;
  let segments = 0;
  const delivered = new Set<number>();
  let rowSettled = false;
  const fail = (error: unknown): false => {
    failure = error instanceof Error ? error : new Error(String(error));
    lostPort ||= failure.message === NO_PORT || port() === undefined;
    return false;
  };
  /**
   * The turn's row says what was heard, once; false when there is no `unspoken` row to settle. After a failed send too,
   * so the retry reads what really played; with nothing played the row then stays `unspoken`.
   * The row of a withdrawn answer stays `unspoken` too: the mouth does not see it, and the brain reads it as not heard.
   */
  const settleRow = async (): Promise<boolean> => {
    if (withdrawn || (failure !== undefined && played.trim() === "")) return false;
    if (!rowSettled) rowSettled = await settleHeard(database, conv, seq, played);
    return rowSettled;
  };
  /** One segment in the slot it holds; a failed send throws. */
  const speak = async (raw: string, index: number, slot: WakeSlot): Promise<void> => {
    // Read each time: `abort`, or with one mind the owner's words, can stop the brain while this segment holds the slot.
    const stopped = () => slot.controller?.signal.aborted === true;
    const silenced = () => slot.speech?.signal.aborted === true;
    // The brain was stopped while it held the slot: nothing more is spoken.
    if (stopped()) {
      cut = true;
      over = true;
      return;
    }
    // The owner spoke before the segment began: it alone is not spoken.
    if (silenced()) {
      cut = true;
      return;
    }
    if (spoke === undefined) {
      const latest = await database.get<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM ha_events");
      spoke = latest?.seq ?? 0;
      spokeAt = now();
    }
    const channel = port();
    if (channel === undefined) throw new Error(NO_PORT);
    const result = await channel.send(raw.trim(), { seq });
    if (!result.ok) throw new Error(result.reason);
    delivered.add(index);
    const done = await database.get<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM ha_events");
    ended = done?.seq ?? 0;
    if (result.cut === true) {
      // The part heard stops inside a sentence, so a later segment does not join it.
      if (result.heard) played += `${result.heard} `;
      cut = true;
      if (slot.speech !== undefined) return;
      // One mind: the owner's next words may find no tail, so the cut stops the brain here and no later round runs.
      slot.controller?.abort();
      over = true;
      return;
    }
    played += raw;
    over = stopped();
    cut ||= over || silenced();
  };
  const sendSegment = (eof: boolean): void => {
    textEnded ||= eof;
    const raw = segment;
    const index = segments++;
    if (kept || raw.trim() === "" || isSilentReply(full)) { segment = ""; return; }
    // A model segment can end inside the marker. Keep its text until the next segment or EOF.
    if (!eof && SILENT_MARKER.startsWith(full.trimStart())) return;
    segment = "";
    queued += 1;
    sending = sending.then(async () => {
      queued -= 1;
      if (failure !== undefined || over) return;
      const slot = await holdSlot();
      if (slot === undefined) {
        cut = true;
        withdrawn = true;
        over = true;
        return;
      }
      let last = false;
      try {
        const sent = await speak(raw, index, slot).then(() => true, fail);
        last = sent && textEnded && queued === 0;
        // The words that cut this segment are answered at its release: that turn reads what of it was heard.
        if ((last || (!sent && textEnded)) && slot.speech !== undefined) await settleRow();
      } finally {
        slot.release(last);
      }
    }).catch((error: unknown) => { fail(error); });
  };
  return {
    push(delta: string): void {
      full += delta;
      segment += delta;
    },
    /** A model round ended, or the whole turn (`eof`): its text is one segment. */
    sendSegment,
    settleRow,
    /** What the sends came to, once every one of them settled. */
    async settled(): Promise<WakeSpeechEnd> {
      await sending;
      return { full, cut, withdrawn, played, delivered, failure, lostPort, spoke, spokeAt, ended };
    },
  };
}
