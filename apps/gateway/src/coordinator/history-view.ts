// Read-only view of a conversation's history window, the protected tail of recent turns, and a
// summary commit that checks a snapshot inside one transaction (k-history-view-1). Archive recall and
// staged compaction read the window without moving its head, and write a summary only when nothing
// it stands for changed since the snapshot was taken.
//
// Callers: `coordinator/journal.ts` (`peekHistory`), archive recall (k-recall-cue-1) and staged
// compaction (k-compact-stage-1). A test passes a temp database.

import { createHash } from "node:crypto";
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { SUMMARY_CHARS } from "./compact";
import { shownChars } from "./heard";
import { append, type Conv, HISTORY_KINDS, HISTORY_STEPS, type JournalEvent, readFloor, saidText } from "./journal";

/** What `history(conv, budgetChars)` would return now, with the facts around it; reading it moves nothing. */
export type HistoryWindowView = {
  reset: number;
  summary?: JournalEvent;
  summarySeq?: number;
  through?: number;
  floor: number;
  anchor?: number;
  /** True when the head is set and the rows from it no longer fit: the next `history` call moves it. */
  wouldReanchor: boolean;
  events: JournalEvent[];
  verbatim: JournalEvent[];
  oldestVisibleVerbatimSeq?: number;
  newestVisibleVerbatimSeq?: number;
  verbatimChars: number;
  remainingBudget: number;
};

type StoredRow = Omit<JournalEvent, "payload"> & { payload: string };

const parsed = (row: StoredRow): JournalEvent => ({ ...row, payload: JSON.parse(row.payload) as Record<string, unknown> });
const kindMarks = (): string => HISTORY_KINDS.map(() => "?").join(", ");
/**
 * The window `journal.history` computes for `(conv, budgetChars)` with head `anchor`, and whether that
 * call would move the head. It never writes and never changes any head. `marked`: the window counts its
 * `[unheard]` lines (k-cutwork-1).
 */
export async function inspectHistoryWindow(
  executor: SqliteExecutor,
  conv: Conv,
  budgetChars: number,
  anchor?: number,
  marked = false,
): Promise<HistoryWindowView> {
  /** A row takes at least one character of the budget, as `history` counts it. */
  const cost = (event: JournalEvent): number => Math.max(1, shownChars(event, marked));
  const { reset, summary, through, floor } = await readFloor(executor, conv);
  const remaining = summary === undefined ? budgetChars : budgetChars - saidText(summary).length;
  const view = (verbatim: JournalEvent[], wouldReanchor: boolean): HistoryWindowView => ({
    reset,
    ...(summary === undefined ? {} : { summary, summarySeq: summary.seq }),
    ...(through === undefined ? {} : { through }),
    floor,
    ...(anchor === undefined ? {} : { anchor }),
    wouldReanchor,
    events: [...(summary === undefined ? [] : [summary]), ...verbatim],
    verbatim,
    ...(verbatim.length === 0 ? {} : { oldestVisibleVerbatimSeq: verbatim[0]!.seq, newestVisibleVerbatimSeq: verbatim.at(-1)!.seq }),
    verbatimChars: verbatim.reduce((sum, event) => sum + shownChars(event, marked), 0),
    remainingBudget: Math.max(0, remaining),
  });
  // `history` returns the summary alone here and leaves the head as it is.
  if (remaining <= 0) return view([], false);
  if (anchor !== undefined && anchor > floor) {
    const fromAnchor = (await executor.all<StoredRow>(
      `SELECT * FROM ha_events WHERE conv = ? AND kind IN (${kindMarks()}) AND seq >= ? ORDER BY seq ASC LIMIT ?`,
      conv,
      ...HISTORY_KINDS,
      anchor,
      remaining + 1,
    )).map(parsed);
    if (fromAnchor.reduce((sum, event) => sum + cost(event), 0) <= remaining) return view(fromAnchor, false);
  }
  const newest = (await executor.all<StoredRow>(
    `SELECT * FROM ha_events WHERE conv = ? AND kind IN (${kindMarks()}) AND seq > ? ORDER BY seq DESC LIMIT ?`,
    conv,
    ...HISTORY_KINDS,
    floor,
    remaining,
  )).map(parsed);
  const fit = (room: number): JournalEvent[] => {
    const kept: JournalEvent[] = [];
    let used = 0;
    for (const event of newest) {
      used += cost(event);
      if (used > room) break;
      kept.push(event);
    }
    return kept;
  };
  const stepped = fit(remaining - Math.floor(remaining / HISTORY_STEPS));
  return view((stepped.length > 0 ? stepped : fit(remaining)).reverse(), anchor !== undefined);
}

/** The `HISTORY_KINDS` rows of `conv` above its floor, oldest first, with the floor state they were read at. */
export async function readPendingRows(executor: SqliteExecutor, conv: Conv): Promise<{ reset: number; summarySeq?: number; floor: number; rows: JournalEvent[] }> {
  const { reset, summary, floor } = await readFloor(executor, conv);
  const rows = (await executor.all<StoredRow>(
    `SELECT * FROM ha_events WHERE conv = ? AND kind IN (${kindMarks()}) AND seq > ? ORDER BY seq ASC`,
    conv,
    ...HISTORY_KINDS,
    floor,
  )).map(parsed);
  return { reset, ...(summary === undefined ? {} : { summarySeq: summary.seq }), floor, rows };
}

/** Where the protected tail of recent turns starts, and what lies before it (k-history-view-1). */
export type ProtectedBoundary = {
  /** The newest seq a summary may stand for; undefined when every pending row is in the protected tail. */
  maxThrough?: number;
  protectedFromSeq?: number;
  protectedChars: number;
  compactableChars: number;
  compactableLines: number;
};

export const MIN_RECENT_TURNS = 4;
export const MIN_RECENT_CHARS = 12_800;

/**
 * The boundary that keeps at least `minRecentTurns` whole turns and `minRecentChars` characters of the
 * pending rows (oldest first) verbatim. A turn starts at an `owner_said` or `wake` row and holds every
 * row up to the next start, so a question is never split from its reply; rows before the first start
 * form one turn of their own.
 */
export function protectedBoundary(
  rows: readonly JournalEvent[],
  options: { minRecentTurns?: number; minRecentChars?: number } = {},
): ProtectedBoundary {
  const minTurns = options.minRecentTurns ?? MIN_RECENT_TURNS;
  const minChars = options.minRecentChars ?? MIN_RECENT_CHARS;
  const turns: JournalEvent[][] = [];
  for (const row of rows) {
    if (turns.length === 0 || row.kind === "owner_said" || row.kind === "wake") turns.push([row]);
    else turns.at(-1)!.push(row);
  }
  let start = turns.length;
  let protectedChars = 0;
  while (start > 0 && (turns.length - start < minTurns || protectedChars < minChars)) {
    start -= 1;
    protectedChars += turns[start]!.reduce((sum, row) => sum + saidText(row).length, 0);
  }
  const before = turns.slice(0, start).flat();
  return {
    ...(before.length === 0 ? {} : { maxThrough: before.at(-1)!.seq }),
    ...(start < turns.length ? { protectedFromSeq: turns[start]![0]!.seq } : {}),
    protectedChars,
    compactableChars: before.reduce((sum, row) => sum + saidText(row).length, 0),
    compactableLines: before.length,
  };
}

/**
 * A short SHA-256 over `(seq, kind, saidText)` of every `HISTORY_KINDS` row of `conv` with
 * `floor < seq <= through`. It changes when `journal.heard` rewrites a covered reply in place.
 */
export async function digestHistoryRange(executor: SqliteExecutor, conv: Conv, floor: number, through: number): Promise<string> {
  const rows = (await executor.all<StoredRow>(
    `SELECT * FROM ha_events WHERE conv = ? AND kind IN (${kindMarks()}) AND seq > ? AND seq <= ? ORDER BY seq ASC`,
    conv,
    ...HISTORY_KINDS,
    floor,
    through,
  )).map(parsed);
  const hash = createHash("sha256");
  for (const row of rows) hash.update(`${JSON.stringify([row.seq, row.kind, saidText(row)])}\n`);
  return hash.digest("hex").slice(0, 32);
}

/** The snapshot a summary was written against. */
export type SummarySnapshot = { resetSeq: number; previousSummarySeq?: number; rangeDigest: string; maxThrough: number };

export type CommitResult = { ok: true; seq: number; covered: number; following: number } | { ok: false; reason: string };

/**
 * Appends a `summary` row only when, inside one transaction, the conversation still matches
 * `expected`: the same reset and newest summary, a `through` above the floor, at most `maxThrough`
 * and on a history row of `conv`, and the covered rows unchanged. `covered` counts the rows from
 * the floor to `through`, `following` the rows after it.
 */
export async function commitVersionedSummary(input: {
  database: SqliteDatabase;
  conv: Conv;
  summaryText: string;
  through: number;
  expected: SummarySnapshot;
  now?: () => number;
}): Promise<CommitResult> {
  const { database, conv, summaryText, through, expected } = input;
  if (summaryText.trim() === "") return { ok: false, reason: "the summary is empty" };
  if (summaryText.length > SUMMARY_CHARS) return { ok: false, reason: `the summary is longer than ${SUMMARY_CHARS} characters` };
  return database.transaction(async (tx): Promise<CommitResult> => {
    const { reset, summary, floor } = await readFloor(tx, conv);
    if (reset !== expected.resetSeq) return { ok: false, reason: `reset moved from #${expected.resetSeq} to #${reset}` };
    if (summary?.seq !== expected.previousSummarySeq) return { ok: false, reason: "another summary landed after the snapshot" };
    if (through <= floor) return { ok: false, reason: `through #${through} is not above the floor #${floor}` };
    if (through > expected.maxThrough) return { ok: false, reason: `through #${through} is past the protected boundary #${expected.maxThrough}` };
    const own = await tx.get<{ seq: number }>(
      `SELECT seq FROM ha_events WHERE seq = ? AND conv = ? AND kind IN (${kindMarks()})`,
      through,
      conv,
      ...HISTORY_KINDS,
    );
    if (own === undefined) return { ok: false, reason: `#${through} is not a history line of ${conv}` };
    if (await digestHistoryRange(tx, conv, floor, through) !== expected.rangeDigest) return { ok: false, reason: "a covered line changed after the snapshot" };
    const counts = await tx.get<{ covered: number; following: number }>(
      `SELECT COUNT(CASE WHEN seq <= ? THEN 1 END) AS covered, COUNT(CASE WHEN seq > ? THEN 1 END) AS following
         FROM ha_events WHERE conv = ? AND kind IN (${kindMarks()}) AND seq > ?`,
      through,
      through,
      conv,
      ...HISTORY_KINDS,
      floor,
    );
    const seq = await append(tx, { at: (input.now ?? Date.now)(), kind: "summary", conv, payload: { text: summaryText, through } });
    return { ok: true, seq, covered: counts?.covered ?? 0, following: counts?.following ?? 0 };
  });
}
