// Plan B of the idle compaction (k-compactplanb-1): when an owner conversation stays quiet and over
// its history budget, and the idle note to `self` (Plan A, `ops/idle-note.ts`) was not followed by a
// summary within COMPACT_PLAN_B_WAIT_MS, this host job starts one silent turn in that conversation's
// own context with a factual input. The host writes no summary and gives no step (K2, K3): whether to
// call `compact_conversation` belongs to the turn. It never preempts: a busy conversation is skipped,
// `cancel` (intake's `onOwnerInput`) aborts the turn in flight at once, and a new line in the conversation
// aborts it at the next tick. The turn itself writes no line (`controller/compact-turn.ts`, d-compact-isolation-1),
// so only a real line moves the newest seq and a turn spanning ticks never cancels itself.
//
// Caller: `voice-background.ts` when its caller gives `compactTurn`. A test passes a temp database,
// a scripted `isBusy` and `runCompactTurn`, a fixed time zone and a stage sink.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Stage } from "../agent/memory";
import { historyChars } from "../controller/context";
import { createJournal, type Conv, type PendingLines } from "../coordinator/journal";
import type { HostJob } from "./host-tick";
import { IDLE_MS } from "./idle-note";
import { localStamp } from "./wake";

/** Wait after the Plan A note before Plan B fires, so `self` handles the note first. */
export const COMPACT_PLAN_B_WAIT_MS = 30 * 60 * 1000;

const OWNER_CONVS: readonly Conv[] = ["page", "device", "telegram", "chat"] as const;

/** Facts of a quiet, overflowing owner conversation for its own silent turn: no advice, no step (K3). */
export function compactPlanBInput(
  conv: Conv,
  pending: Pick<PendingLines, "through" | "first" | "last" | "lines" | "chars" | "lastAt">,
  now: number,
  timeZone: string,
  budget: number,
): string {
  const lastAt = pending.lastAt ?? now;
  const range = `${pending.lines} lines, ${pending.chars} characters, from line #${pending.first ?? 0} to line #${pending.last ?? 0}`;
  const body = pending.through !== undefined
    ? `After its summary, which reaches line #${pending.through}, it holds ${range}.`
    : `It has no summary and holds ${range}.`;
  return [
    `[idle-compact] Your conversation ${conv} has had no line since ${localStamp(lastAt, timeZone)}; now ${localStamp(now, timeZone)}.`,
    body,
    `A turn of ${conv} carries at most ${budget} characters of its lines.`,
    `The earlier idle note about ${conv} in self was not followed by a summary.`,
    `This turn runs in ${conv}'s own context and is silent: nothing it says is sent to the owner. compact_conversation is available.`,
    "The owner did not ask for anything.",
  ].join(" ");
}

export type IdleCompactJobDeps = {
  database: SqliteDatabase;
  timeZone: string;
  onStage: Stage;
  /** Intake's read-only busy check (`intake.isBusy`). */
  isBusy(conv: Conv): boolean;
  /** Runs one silent turn of `conv` with `input`; `signal` aborts it. */
  runCompactTurn(conv: Conv, input: string, signal: AbortSignal): Promise<unknown>;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The Plan B host job (k-compactplanb-1): at most one silent compaction turn per quiet period per owner conversation. */
export function idleCompactJobOf(deps: IdleCompactJobDeps): HostJob & { cancel(conv: Conv): void } {
  const journal = createJournal(deps.database);
  /** The turn in flight per conversation and the newest line seq when it started. */
  const inFlight = new Map<Conv, { seq: number; controller: AbortController }>();
  /** `conv:last` of each quiet period already handled. */
  const fired = new Set<string>();
  /** The Plan A note's time when no summary came after it, else undefined. */
  const unansweredNote = async (conv: Conv): Promise<number | undefined> => {
    const note = await deps.database.get<{ created_at: number }>(
      "SELECT created_at FROM ha_notifications WHERE task = ? ORDER BY created_at DESC LIMIT 1",
      `self:idle:${conv}`,
    );
    if (note === undefined) return undefined;
    const summary = await deps.database.get<{ seq: number }>(
      "SELECT seq FROM ha_events WHERE conv = ? AND kind = 'summary' AND at >= ? LIMIT 1",
      conv,
      note.created_at,
    );
    return summary === undefined ? note.created_at : undefined;
  };
  return {
    name: "idleCompact",
    run: async (now) => {
      for (const conv of OWNER_CONVS) {
        const newest = await journal.newest(conv);
        const running = inFlight.get(conv);
        if (running !== undefined) {
          // A new line in the conversation means the owner is back: the silent turn stops (a second guard behind `cancel`).
          if (newest !== undefined && newest.seq !== running.seq) running.controller.abort();
          continue;
        }
        if (deps.isBusy(conv)) continue;
        if (newest === undefined || now - newest.at < IDLE_MS) continue;
        const pending = await journal.pending(conv);
        const budget = historyChars(false);
        if (pending.chars <= budget || pending.last === undefined) continue;
        const last = pending.last;
        const key = `${conv}:${last}`;
        if (fired.has(key)) continue;
        const noteAt = await unansweredNote(conv);
        if (noteAt === undefined || now - noteAt < COMPACT_PLAN_B_WAIT_MS) continue;
        // The reads above awaited: the owner may have started a turn meanwhile.
        if (deps.isBusy(conv) || inFlight.has(conv)) continue;

        fired.add(key);
        const controller = new AbortController();
        inFlight.set(conv, { seq: newest.seq, controller });
        deps.onStage("idle_compact_triggered", { conv, last, lines: pending.lines, chars: pending.chars });
        // Not awaited, so a long turn never holds the host tick; a failure is one stage line (E3).
        void deps
          .runCompactTurn(conv, compactPlanBInput(conv, pending, now, deps.timeZone, budget), controller.signal)
          .catch((error: unknown) => deps.onStage("idle_compact_failed", { conv, last, message: messageOf(error) }))
          .finally(() => {
            if (inFlight.get(conv)?.controller === controller) inFlight.delete(conv);
          });
      }
    },
    /** Aborts the silent turn of `conv` in flight, if any (intake's `onOwnerInput`). */
    cancel: (conv) => {
      inFlight.get(conv)?.controller.abort();
    },
  };
}
