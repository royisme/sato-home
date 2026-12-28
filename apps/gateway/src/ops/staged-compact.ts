// Staged hot-cache compaction (k-compact-stage-1). After a brain turn of an owner conversation or a space ends, once its
// visible history holds at least STAGED_SOFT_RATIO of the room the summary leaves and an older chunk outside the protected
// recent turns is large enough, a silent candidate turn writes a summary into memory only (`generateCandidate`, candidate
// mode of `controller/compact-turn.ts`). Nothing moves: no row, no k-cachewindow-1 head, no loaded tools. The candidate is
// committed by `commitVersionedSummary` at the start of the first brain turn whose window would re-anchor anyway, so the
// prompt prefix a provider caches breaks once, where it would have broken without the summary. The commit checks the
// snapshot (reset, newest summary, protected boundary, covered lines) in one transaction; a stale candidate is dropped.
// Owner input aborts a generation in flight at once and keeps a ready candidate (new lines only follow its range);
// `clear` (a reset) drops both. After a skip, a failure or an abort, a conversation is evaluated again only once its
// pending lines grew by STAGED_HYSTERESIS_RATIO of the budget. The state lives in memory: a restart forgets it.
//
// Caller: `wiring/controller.ts` (the turn's `beforeBrainContext` and `afterBrainTurn`, intake's `onOwnerInput`, the tool
// runtime's `onReset`). A test passes a temp database, a scripted `generateCandidate` and a stage sink.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Stage } from "../agent/memory";
import { BRAIN_HISTORY_CHARS } from "../controller/context";
import type { StagedSummary } from "../controller/compact-turn";
import { commitVersionedSummary, digestHistoryRange, protectedBoundary, readPendingRows, type SummarySnapshot } from "../coordinator/history-view";
import { saidText, type Conv, type Journal } from "../coordinator/journal";

/** A conversation whose visible lines fill this share of the room left after its summary gets a staged candidate. */
export const STAGED_SOFT_RATIO = 0.60;
/** The share of the budget the compactable chunk must reach, and the growth a conversation needs before it is evaluated again. */
export const STAGED_HYSTERESIS_RATIO = 0.15;

export type StagedCandidate = StagedSummary & SummarySnapshot & { createdAt: number };

export type StagedCompactorDeps = {
  database: SqliteDatabase;
  journal: Pick<Journal, "peekHistory">;
  /** Intake's read-only busy check (`intake.isBusy`). */
  isBusy(conv: Conv): boolean;
  /** The candidate-mode turn: a summary kept in memory reaching at most `maxThrough`, or undefined when it kept none. */
  generateCandidate(conv: Conv, input: string, signal: AbortSignal, maxThrough: number): Promise<StagedSummary | undefined>;
  /** Called after a commit, at the segment switch: the gateway clears the conversation's loaded deferred tools. */
  onCommitted?(conv: Conv): void;
  onStage: Stage;
  /** The brain's history budget; default BRAIN_HISTORY_CHARS. */
  budget?: number;
  /** The wait after a turn ends before the busy check, and between busy checks; default 1000 ms. */
  settleMs?: number;
  /** Busy checks before the evaluation gives up until the next turn end; default 60. */
  busyChecks?: number;
  now?(): number;
};

type State = {
  status: "idle" | "generating" | "ready";
  candidate?: StagedCandidate;
  /** Pending characters when the last evaluation ended without a candidate, or after the last commit. */
  lastEvaluatedChars?: number;
  controller?: AbortController;
};

/** Facts of the candidate turn's conversation: no advice, no step (K3). */
export function stagedCandidateInput(conv: string, facts: { lines: number; chars: number; budget: number; maxThrough: number; protectedFromSeq?: number }): string {
  return [
    `[staged-compact] Your conversation ${conv} holds ${facts.lines} lines, ${facts.chars} characters, after its summary.`,
    `A turn of ${conv} carries at most ${facts.budget} characters of its lines.`,
    facts.protectedFromSeq === undefined ? "" : `The recent turns from line #${facts.protectedFromSeq} stay verbatim.`,
    `A summary here reaches at most line #${facts.maxThrough}; it is kept aside and replaces those lines when the window next moves.`,
    `This turn runs in ${conv}'s own context and is silent: nothing it says is sent to the owner. compact_conversation is available.`,
    "The owner did not ask for anything.",
  ].filter((part) => part !== "").join(" ");
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type StagedCompactor = ReturnType<typeof createStagedCompactor>;

export function createStagedCompactor(deps: StagedCompactorDeps) {
  const budget = deps.budget ?? BRAIN_HISTORY_CHARS;
  const now = deps.now ?? (() => Date.now());
  const step = Math.floor(budget * STAGED_HYSTERESIS_RATIO);
  const states = new Map<Conv, State>();
  const stateOf = (conv: Conv): State => {
    const found = states.get(conv);
    if (found !== undefined) return found;
    const fresh: State = { status: "idle" };
    states.set(conv, fresh);
    return fresh;
  };
  const pendingChars = async (conv: Conv): Promise<number> =>
    (await readPendingRows(deps.database, conv)).rows.reduce((sum, row) => sum + saidText(row).length, 0);

  /** One evaluation, and the generation it may start; never throws (E3). */
  async function onTurnEnd(conv: Conv): Promise<void> {
    if (conv === "self") return;
    const state = stateOf(conv);
    if (state.status === "generating") return;
    if (state.status === "ready" && state.candidate !== undefined) {
      const kept = state.candidate;
      const floor = await readPendingRows(deps.database, conv).catch(() => undefined);
      if (floor !== undefined && floor.reset === kept.resetSeq && floor.summarySeq === kept.previousSummarySeq) return;
      if (state.candidate !== kept) return;
      state.candidate = undefined;
      state.status = "idle";
      deps.onStage("staged_compact_discarded", { conv, through: kept.through, reason: "the summary or reset moved" });
    }
    const controller = new AbortController();
    state.status = "generating";
    state.controller = controller;
    const settle = deps.settleMs ?? 1000;
    let pending = 0;
    /** Ends this evaluation without a candidate; `evaluated` records the hysteresis mark. */
    const end = (evaluated: boolean) => {
      if (state.controller !== controller) return;
      state.controller = undefined;
      state.status = "idle";
      if (evaluated) state.lastEvaluatedChars = pending;
    };
    try {
      await pause(settle);
      for (let checks = 1; deps.isBusy(conv); checks += 1) {
        if (controller.signal.aborted || checks >= (deps.busyChecks ?? 60)) return end(false);
        await pause(settle);
      }
      if (controller.signal.aborted) return end(false);
      const view = await deps.journal.peekHistory(conv, budget);
      const { reset, summarySeq, floor, rows } = await readPendingRows(deps.database, conv);
      pending = rows.reduce((sum, row) => sum + saidText(row).length, 0);
      const boundary = protectedBoundary(rows);
      const hot = view.verbatimChars >= Math.floor(view.remainingBudget * STAGED_SOFT_RATIO);
      const grown = state.lastEvaluatedChars === undefined || pending >= state.lastEvaluatedChars + step;
      const maxThrough = boundary.maxThrough;
      if (!hot || !grown || maxThrough === undefined || boundary.compactableChars < step || controller.signal.aborted) return end(false);
      const before = await digestHistoryRange(deps.database, conv, floor, maxThrough);
      deps.onStage("staged_compact_started", { conv, maxThrough, chars: pending, compactable: boundary.compactableChars });
      const input = stagedCandidateInput(conv, { lines: rows.length, chars: pending, budget, maxThrough, ...(boundary.protectedFromSeq === undefined ? {} : { protectedFromSeq: boundary.protectedFromSeq }) });
      const staged = await deps.generateCandidate(conv, input, controller.signal, maxThrough);
      if (controller.signal.aborted || state.controller !== controller) {
        deps.onStage("staged_compact_skipped", { conv, reason: "cancelled" });
        return end(true);
      }
      if (staged === undefined) {
        deps.onStage("staged_compact_skipped", { conv, reason: "no_change" });
        return end(true);
      }
      // A covered line rewritten while the turn ran (`journal.heard`) makes the summary stale before it is kept.
      if (staged.through > maxThrough || await digestHistoryRange(deps.database, conv, floor, maxThrough) !== before) {
        deps.onStage("staged_compact_skipped", { conv, reason: "stale" });
        return end(true);
      }
      const rangeDigest = await digestHistoryRange(deps.database, conv, floor, staged.through);
      if (state.controller !== controller) return;
      state.controller = undefined;
      state.status = "ready";
      state.candidate = { ...staged, resetSeq: reset, ...(summarySeq === undefined ? {} : { previousSummarySeq: summarySeq }), rangeDigest, maxThrough, createdAt: now() };
      deps.onStage("staged_compact_ready", { conv, through: staged.through, maxThrough, chars: staged.summaryText.length });
    } catch (error) {
      deps.onStage("staged_compact_failed", { conv, message: messageOf(error) });
      end(true);
    }
  }

  /** Commits a ready candidate when this turn's window would re-anchor anyway; true when a summary was written. Never throws. */
  async function maybeCommitBeforeTurn(conv: Conv): Promise<boolean> {
    const state = states.get(conv);
    const candidate = state?.candidate;
    if (state === undefined || candidate === undefined) return false;
    try {
      const view = await deps.journal.peekHistory(conv, budget);
      if (!view.wouldReanchor || state.candidate !== candidate) return false;
      state.candidate = undefined;
      state.status = "idle";
      const { summaryText, through, resetSeq, previousSummarySeq, rangeDigest, maxThrough } = candidate;
      const result = await commitVersionedSummary({ database: deps.database, conv, summaryText, through, now,
        expected: { resetSeq, rangeDigest, maxThrough, ...(previousSummarySeq === undefined ? {} : { previousSummarySeq }) } });
      if (!result.ok) {
        deps.onStage("staged_compact_discarded", { conv, through, reason: result.reason });
        return false;
      }
      deps.onCommitted?.(conv);
      state.lastEvaluatedChars = await pendingChars(conv);
      deps.onStage("staged_compact_committed", { conv, seq: result.seq, through, covered: result.covered, following: result.following });
      return true;
    } catch (error) {
      deps.onStage("staged_compact_failed", { conv, step: "commit", message: messageOf(error) });
      return false;
    }
  }

  return {
    onTurnEnd,
    maybeCommitBeforeTurn,
    /** Owner input: a generation in flight stops now; a ready candidate stays. */
    cancelGeneration(conv: Conv): void {
      const state = states.get(conv);
      if (state?.status !== "generating") return;
      state.controller?.abort();
      state.controller = undefined;
      state.status = "idle";
    },
    /** A reset: the generation in flight and any ready candidate are dropped. */
    clear(conv: Conv): void {
      const state = states.get(conv);
      state?.controller?.abort();
      states.delete(conv);
    },
    /** For the owner's view and tests: the state of `conv`. */
    statusOf: (conv: Conv): { status: State["status"]; candidate?: StagedCandidate } => {
      const state = states.get(conv);
      return state === undefined ? { status: "idle" } : { status: state.status, ...(state.candidate === undefined ? {} : { candidate: state.candidate }) };
    },
  };
}
