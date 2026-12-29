// What the owner heard of a brain reply on voice with two minds (k-cutwork-1): its row is written `unspoken` when the
// text ends, settled here once its sends are over, and what he missed is one `[unheard]` line in the history of both
// minds. Holds the SQL twin of `saidText` too, so every reader takes only spoken words as said.
//
// Callers: `controller/turn.ts`, `intake.ts` and `delivery.ts` write or settle a row; `controller/context.ts` and
// `controller/mouth-view.ts` show the line; `journal.ts`, `history-view.ts` and `ops/idle-note.ts` count it. A test
// passes a temp database.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { isSilentReply, saidText, type Conv, type JournalEvent } from "./journal";

/** The said text of a row of any kind in SQL, as `saidText` (`journal.ts`) reads it; '' when it has none. */
export const SAID_SQL = `COALESCE(CASE kind
  WHEN 'agent_said' THEN CASE WHEN (json_extract(payload, '$.interrupted') = 1 OR json_extract(payload, '$.unspoken') = 1)
    AND json_type(payload, '$.heard') = 'text' THEN json_extract(payload, '$.heard') ELSE json_extract(payload, '$.full') END
  WHEN 'command' THEN json_extract(payload, '$.fact') ELSE json_extract(payload, '$.text') END, '')`;

/** Voice is where a reply is written before it is heard; with one mind (`oneMind` true) its rows stay as they were. */
export const twoMinds = (conv: Conv, oneMind: boolean | undefined): boolean => (conv === "device" || conv === "page") && oneMind !== true;

/** The fields of a brain reply that has not been spoken yet, to spread over its row; none for a silent one, which nobody will speak. */
export const unspokenYet = (full: string): { heard?: string; unspoken?: true } => (isSilentReply(full) ? {} : { heard: "", unspoken: true });

/** Compared without white space: a note's texts are joined in the row and not in what was played. */
const lengthOf = (text: string): number => text.replace(/\s+/g, "").length;

/**
 * The sends of the wake `replyTo` are over and `played` is what the owner heard: its `unspoken` row says so now. False
 * when there is no such row, as with one mind.
 */
export async function settleHeard(database: SqliteDatabase, conv: Conv, replyTo: number, played: string): Promise<boolean> {
  return database.transaction(async (tx) => {
    const rows = await tx.all<{ seq: number; payload: string }>(
      `SELECT seq, payload FROM ha_events WHERE conv = ? AND kind = 'agent_said' AND seq > ?
        AND json_extract(payload, '$.reply_to') = ? AND json_extract(payload, '$.unspoken') = 1`,
      conv, replyTo, replyTo,
    );
    for (const row of rows) {
      const { unspoken: _, ...payload } = JSON.parse(row.payload) as Record<string, unknown> & { full: string };
      const whole = lengthOf(played) >= lengthOf(payload.full);
      // The text of a stopped turn is not all it had to say, so its row stays `interrupted` when it was played whole.
      const settled = { ...payload, heard: whole ? payload.full : played.trim(), interrupted: payload.interrupted === true || !whole };
      await tx.run("UPDATE ha_events SET payload = ? WHERE seq = ?", JSON.stringify(settled), row.seq);
    }
    return rows.length > 0;
  });
}

/**
 * The host's line after a brain reply the owner did not hear whole: the whole text, for the mind that reads it. `at` is
 * the row's date and time. Undefined for every other row, and never for the mouth's own.
 */
export function unheardLine(event: Pick<JournalEvent, "kind" | "payload">, mind: "brain" | "mouth", at: string): string | undefined {
  const { full, heard, interrupted, unspoken } = event.payload;
  if (event.kind !== "agent_said" || event.payload.mind !== "brain" || (interrupted !== true && unspoken !== true)) return undefined;
  if (typeof full !== "string" || typeof heard !== "string" || isSilentReply(full) || lengthOf(heard) >= lengthOf(full)) return undefined;
  const wrote = mind === "brain" ? "you wrote" : "your brain wrote";
  if (heard.trim() === "") return `[unheard] ${wrote[0]!.toUpperCase()}${wrote.slice(1)} this for the owner at ${at}, and he has not heard it: «${full.trim()}»`;
  return `[unheard] You were interrupted here: of this answer, which ${wrote} at ${at}, the owner has heard only the words above. The whole answer: «${full.trim()}»`;
}

/** The characters a row takes of a history window: its said text, and with two minds (`marked`) its `[unheard]` line, measured in its longer form. */
export const shownChars = (event: Pick<JournalEvent, "kind" | "payload">, marked: boolean): number =>
  saidText(event).length + (marked ? unheardLine(event, "mouth", "2026-12-29 21:02")?.length ?? 0 : 0);
