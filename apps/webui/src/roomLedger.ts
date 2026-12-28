// The room ledger (k-webuiledger-1): the pure rules by which a room's lines, the page's own sends and the
// stream's `idle` meet. Three races it closes: a `lines` snapshot asked before a room was entered again
// (`entryFence`), a snapshot asked before a line came live that would drop that line (`liveWrite`
// ticks), and the page's own send shown twice or flickering when its line comes back (`sendKey`, the
// `clientMsgId` the send gave and the server returns with the line). The server's `seq` stays the one
// order of lines. No framework: the chat store calls these and a test calls them directly.
//
// Callers: `chatStore.ts` (merge, snapshot, claim), `roomStream.ts` (`idleOutcome`), `Timeline.tsx`
// (`shownLines`, `rowKey`). A test: `roomLedger.test.ts`.
import type { ChatLine } from "./api";

/** One send the page made whose line has not come back yet: its key, the owner's words and when it was typed. */
export type PendingSend = { sendKey: string; text: string; at: number };

/** Where a `lines` read started: the room's entry it was asked in, and the ledger's tick then. */
export type ReadTicket = { fence: number; tick: number };

/** What the ledger keeps of one room beside its lines. */
export type LedgerRoom = {
  lines: ChatLine[];
  /** Bumped each time the room is entered; a snapshot asked under an older fence writes nothing. */
  entry: number;
  /** The tick of each seq's last live write (a stream `line`); a snapshot asked before it keeps that line. */
  liveAt: Record<number, number>;
  pending: PendingSend[];
};

/** Lines of both lists, one per seq, in seq order; a later copy of a seq replaces an earlier one. */
export function mergeLines(held: readonly ChatLine[], added: readonly ChatLine[]): ChatLine[] {
  const bySeq = new Map(held.map((line) => [line.seq, line]));
  for (const line of added) bySeq.set(line.seq, line);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** The sends still waiting: one whose key a line now carries is claimed by that line. */
export function claimPending(pending: readonly PendingSend[], lines: readonly ChatLine[]): PendingSend[] {
  const claimed = new Set(lines.map((line) => line.clientMsgId).filter((id) => id !== undefined));
  return claimed.size === 0 ? [...pending] : pending.filter((send) => !claimed.has(send.sendKey));
}

/**
 * Whether a `newest` snapshot may replace the room's lines, and with what. Asked under an older entry: no.
 * Otherwise the snapshot's lines, plus each held line it lacks that came live after the read started,
 * because the read could not have seen it.
 */
export function decideSnapshotApplication(
  room: Pick<LedgerRoom, "lines" | "entry" | "liveAt">,
  snapshot: readonly ChatLine[],
  ticket: ReadTicket,
): { apply: false } | { apply: true; lines: ChatLine[] } {
  if (ticket.fence !== room.entry) return { apply: false };
  const kept = room.lines.filter((line) => (room.liveAt[line.seq] ?? -1) > ticket.tick);
  return { apply: true, lines: mergeLines(kept, snapshot) };
}

/** The live-write ticks of the lines still held; the others are forgotten. */
export function keptLiveAt(liveAt: Record<number, number>, lines: readonly ChatLine[]): Record<number, number> {
  const kept: Record<number, number> = {};
  for (const line of lines) if (liveAt[line.seq] !== undefined) kept[line.seq] = liveAt[line.seq];
  return kept;
}

/**
 * What an `idle` frame asks of the page: `complete` (the turn-end work: running off, the idle count, the
 * partial's expiry and the list's read) unless its reason is `reset`, and `failed` for `failed`. A frame
 * from an older gateway has no reason: `failed: true` is a failure and `{}` an end. Undefined: not a frame.
 */
export function idleOutcome(data: unknown): { complete: boolean; failed: boolean } | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const reason = "reason" in data ? data.reason : undefined;
  if (reason === "reset") return { complete: false, failed: false };
  return { complete: true, failed: reason === "failed" || ("failed" in data && data.failed === true) };
}

/** A pending send as a line the timeline can show; its seq is not the server's and never leaves the view. */
export const pendingLine = (send: PendingSend): ChatLine => ({
  seq: Number.MAX_SAFE_INTEGER,
  at: send.at,
  kind: "owner_said",
  text: send.text,
  missing: 0,
  clientMsgId: send.sendKey,
});

/** The rows a room shows: its lines, then its sends still waiting. */
export const shownLines = (room: Pick<LedgerRoom, "lines" | "pending">): ChatLine[] =>
  room.pending.length === 0 ? room.lines : [...room.lines, ...room.pending.map(pendingLine)];

/** A row's key: the send's key while it waits and after its line claims it, else the line's seq. */
export const rowKey = (line: ChatLine): string | number => line.clientMsgId ?? line.seq;
