// The idle-conversation host job (k-idle-1): checks each owner conversation on the 30 s host tick
// and, once per quiet period (2 hours without a line and more unsummarized characters than the largest history budget a turn of the conversation carries), writes
// one `self_input` outbox row for `self` stating those facts. It never blocks an owner channel
// or writes a summary itself. The note also states which lines are in no turn now, the newest brain
// reading of the conversation and the previous note's outcome (k-idlefacts-1): facts only, no step.
//
// Caller: `voice-background.ts`. A test passes a temp database, the real notifier, a recording
// announce hook, a fixed time zone and a stage sink.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Stage } from "../agent/memory";
import { historyChars } from "../controller/context";
import type { ContextUse } from "../controller/turn";
import { shownChars, twoMinds } from "../coordinator/heard";
import { createJournal, HISTORY_KINDS, readFloor, saidText, type Conv, type EventKind, type PendingLines } from "../coordinator/journal";
import type { Notifier } from "../reach/notify";
import type { Notification } from "../types";
import type { HostJob } from "./host-tick";
import { localStamp, selfInputRow } from "./wake";

/** Quiet period without a pending line before an idle note fires: two hours, starting value in code (k-idle-1). */
export const IDLE_MS = 2 * 60 * 60 * 1000;

const OWNER_CONVS: readonly Conv[] = ["page", "device", "telegram", "chat"] as const;

/** The extra facts of an idle note (k-idlefacts-1); each one is left out when it is not known. */
export type IdleFacts = {
  /** The oldest pending lines that fit no history window of the largest budget. */
  outside?: { first: number; last: number; chars: number };
  /** The conversation's newest brain reading, in memory until a restart. */
  use?: Pick<ContextUse, "at" | "model" | "window" | "first" | "used" | "cache">;
  /** The previous idle note of the conversation, and whether a summary was written after it. */
  previous?: { at: number; summaryAfter: boolean };
};

/** The sentences of `facts`, in a fixed order (k-idlefacts-1). */
function factText(conv: Conv, facts: IdleFacts, timeZone: string): string[] {
  const out: string[] = [];
  if (facts.outside !== undefined) {
    const { first, last, chars } = facts.outside;
    out.push(`Lines #${first} to #${last}, ${chars} characters, are in no turn of ${conv} now.`);
    out.push("compact_conversation writes a summary so those earlier lines stay represented in turns.");
  }
  if (facts.use !== undefined) {
    const { at, model, window, first, used, cache } = facts.use;
    const of = window === undefined ? "" : ` of a ${window}-token window`;
    out.push(`Your newest brain turn of ${conv}, at ${localStamp(at, timeZone)} on ${model}, used ${used} tokens${of}; its first request read ${cache.read} of ${first} prompt tokens from the provider's cache.`);
  }
  if (facts.previous !== undefined) {
    const after = facts.previous.summaryAfter ? "a summary of it was written after that note" : "no summary of it was written after that note";
    out.push(`Your previous idle note about ${conv} came at ${localStamp(facts.previous.at, timeZone)}; ${after}.`);
  }
  return out;
}

/** Facts of a quiet owner conversation for `self` (k-idle-1): exact wording for with or without a summary, then `facts` (k-idlefacts-1). */
export function idleInput(
  conv: Conv,
  pending: Pick<PendingLines, "through" | "first" | "last" | "lines" | "chars" | "lastAt">,
  now: number,
  timeZone: string,
  budget: number,
  facts: IdleFacts = {},
): string {
  const lastAt = pending.lastAt ?? now;
  const first = pending.first ?? 0;
  const last = pending.last ?? 0;
  const head = `[idle] Your conversation ${conv} has had no line since ${localStamp(lastAt, timeZone)}; now ${localStamp(now, timeZone)}.`;
  const body = pending.through !== undefined
    ? `After its summary, which reaches line #${pending.through}, it holds ${pending.lines} lines, ${pending.chars} characters, from line #${first} to line #${last}. A turn of ${conv} carries its summary and then the newest lines after it, at most ${budget} characters in all.`
    : `It has no summary and holds ${pending.lines} lines, ${pending.chars} characters, from line #${first} to line #${last}. A turn of ${conv} carries its newest lines, at most ${budget} characters.`;
  return [head, body, ...factText(conv, facts, timeZone), "The owner did not ask for anything."].join(" ");
}

/**
 * The pending lines no history window of `budget` holds (k-idlefacts-1). A window is the rows from its
 * first one to the newest, within what the summary leaves of `budget` (`journal.history`), so a row
 * before the oldest start that fits is in no turn, whatever the window's anchor. `marked`: the window counts
 * its `[unheard]` lines (k-cutwork-1).
 */
export async function outsideLines(database: SqliteDatabase, conv: Conv, budget: number, marked = false): Promise<IdleFacts["outside"]> {
  const { summary, floor } = await readFloor(database, conv);
  const remaining = summary === undefined ? budget : budget - saidText(summary).length;
  const rows = await database.all<{ seq: number; kind: EventKind; payload: string }>(
    `SELECT seq, kind, payload FROM ha_events WHERE conv = ? AND kind IN (${HISTORY_KINDS.map(() => "?").join(", ")}) AND seq > ? ORDER BY seq DESC`,
    conv,
    ...HISTORY_KINDS,
    floor,
  );
  let used = 0;
  let at = 0;
  for (; at < rows.length; at++) {
    used += Math.max(1, shownChars({ kind: rows[at]!.kind, payload: JSON.parse(rows[at]!.payload) as Record<string, unknown> }, marked));
    if (used > remaining) break;
  }
  const out = rows.slice(at);
  if (out.length === 0) return undefined;
  const chars = out.reduce((sum, row) => sum + saidText({ kind: row.kind, payload: JSON.parse(row.payload) as Record<string, unknown> }).length, 0);
  return { first: out.at(-1)!.seq, last: out[0]!.seq, chars };
}

export type IdleJobDeps = {
  database: SqliteDatabase;
  notifier: Pick<Notifier, "enqueue">;
  /** The announce hook (`controller.announce`): delivery takes the new row. */
  announce(notification: Notification): void | Promise<unknown>;
  timeZone: string;
  onStage: Stage;
  /** The controller's newest brain reading of a conversation (`controller.contextOf`); absent or undefined: the note leaves it out. */
  contextOf?(conv: Conv): ContextUse | undefined;
  /** The live switch of voice's one mind, as the journal takes it (k-cutwork-1); absent: two minds. */
  oneMind?(): boolean;
};

/**
 * The idle host job (k-idle-1): once per quiet period per owner conversation (`page`, `device`,
 * `telegram`, `chat`), commits the conversation's `ha_idle` seq with its `self_input` row and announces
 * it. Has no quiet-hours, presence or last-owner-input guard.
 */
export function idleJobOf(deps: IdleJobDeps): HostJob {
  const journal = createJournal(deps.database);
  /** The previous note of `conv` (its outbox row) and whether a summary row came after it (k-idlefacts-1). */
  const previousOf = async (conv: Conv): Promise<IdleFacts["previous"]> => {
    const row = await deps.database.get<{ created_at: number }>(
      "SELECT created_at FROM ha_notifications WHERE task = ? ORDER BY created_at DESC LIMIT 1",
      `self:idle:${conv}`,
    );
    if (row === undefined) return undefined;
    const summary = await deps.database.get<{ seq: number }>(
      "SELECT seq FROM ha_events WHERE conv = ? AND kind = 'summary' AND at >= ? LIMIT 1",
      conv,
      row.created_at,
    );
    return { at: row.created_at, summaryAfter: summary !== undefined };
  };
  return {
    name: "idle",
    run: async (now) => {
      for (const conv of OWNER_CONVS) {
        const newest = await journal.newest(conv);
        if (newest === undefined || now - newest.at < IDLE_MS) continue;
        const recorded = await deps.database.get<{ seq: number }>("SELECT seq FROM ha_idle WHERE conv = ?", conv);
        if (recorded?.seq === newest.seq) continue;
        const pending = await journal.pending(conv);
        const budget = historyChars(false);
        if (pending.chars <= budget || pending.last === undefined) continue;

        const last = pending.last;
        const facts: IdleFacts = {
          outside: await outsideLines(deps.database, conv, budget, twoMinds(conv, deps.oneMind?.())),
          use: deps.contextOf?.(conv),
          previous: await previousOf(conv),
        };
        // `ha_idle` and the `self_input` row commit together so a restart never writes the same period's note twice.
        const row = await deps.database.transaction(async (tx) => {
          await tx.run(
            "INSERT INTO ha_idle (conv, seq) VALUES (?, ?) ON CONFLICT (conv) DO UPDATE SET seq = excluded.seq",
            conv,
            last,
          );
          return deps.notifier.enqueue(
            selfInputRow(`self:idle:${conv}`, "wake", idleInput(conv, pending, now, deps.timeZone, budget, facts)),
            tx,
          );
        });
        await deps.announce(row);
        deps.onStage("idle_note", { conv, lines: pending.lines, chars: pending.chars, last });
      }
    },
  };
}
