// The pre-fire reckoning of a space-bound routine (evo-c1): a fired occurrence's notification
// carries the plan revision its claim bumped to, and delivery re-reads the routine row before the
// `self` turn. Cancelled, disabled, deleted or superseded by a newer revision or occurrence, the
// row is stood down (`superseded`) without its text reaching the model; current, the turn states
// the space's live name (`threads.label`, rename-safe), the scheduled and actual local times, the
// agent's reason and the routine's text. Owns only that reckoning and the own-turn split of a
// `self` batch; `delivery.ts` owns telling rows. Caller: `coordinator/delivery.ts` (`runWake`).
// A test passes the real database and threads over a temporary store.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { localStamp } from "../ops/wake";
import type { StoredNotification } from "../reach/notify";
import type { Label } from "./threads";
import { append } from "./journal";

/** What delivery does with one pending row of a `self` batch, after the reckoning. */
export type RoutineVerdict =
  | { kind: "plain" }
  | { kind: "stale" }
  | { kind: "fresh"; text: string };

type RoutineRow = {
  text: string;
  repeat: string;
  enabled: number;
  status: string;
  plan_revision: number;
  reason: string | null;
};

export type DeliveryRoutine = ReturnType<typeof createDeliveryRoutine>;

export function createDeliveryRoutine(deps: {
  database: SqliteDatabase;
  /** `threads.label`: a thread key as `thread:<current name>`; absent, the key itself is stated. */
  label?: Label;
  now(): number;
  timeZone(): string;
  onStage(stage: string, fields?: Record<string, unknown>): void;
}) {
  /**
   * One row's reckoning: plain when it is no space-bound routine; stale when its routine is gone,
   * cancelled or disabled, or its plan has moved past the revision the claim fired at (`fired` for
   * a claimed once occurrence and `pending` at the next due time for a series both still match
   * that revision); fresh with the turn's facts when the plan is the one that fired.
   */
  async function classify(row: StoredNotification): Promise<RoutineVerdict> {
    const meta = row.routine;
    if (meta?.sourceConv === undefined) return { kind: "plain" };
    const kept = await deps.database.get<RoutineRow>(
      "SELECT text, repeat, enabled, status, plan_revision, reason FROM ha_reminders WHERE id = ? AND kind = 'task'",
      meta.id,
    );
    if (kept === undefined || kept.enabled !== 1 || kept.status === "cancelled" || kept.plan_revision !== meta.revision) {
      return { kind: "stale" };
    }
    const timeZone = deps.timeZone();
    const space = deps.label?.(meta.sourceConv) ?? meta.sourceConv;
    const repeat = kept.repeat === "weekly"
      ? `weekly on ${localStamp(meta.scheduledAt, timeZone).split(" ")[0]}`
      : kept.repeat;
    const text = `[routine ${meta.id}] Due ${localStamp(meta.scheduledAt, timeZone)}; now ${localStamp(deps.now(), timeZone)}. `
      + `Repeat: ${repeat}. Space: ${space}.`
      + (kept.reason === null || kept.reason === "" ? "" : ` Reason: ${kept.reason}.`)
      + ` Kept as: ${kept.text}`;
    return { kind: "fresh", text };
  }

  /** Stand a stale row down: told without a turn, its journal row saying `superseded`. */
  async function supersede(rowId: string): Promise<void> {
    const stood = await deps.database.transaction(async (tx) => {
      const changed = await tx.runCounted(
        "UPDATE ha_notifications SET status = 'acknowledged' WHERE id = ? AND status IN ('pending', 'queued_quiet')",
        rowId,
      );
      if (changed === 0) return false;
      await append(tx, { at: deps.now(), kind: "delivery", conv: "self", payload: { row: rowId, outcome: "superseded" } });
      return true;
    });
    if (stood) deps.onStage("routine_superseded", { row: rowId });
  }

  return { classify, supersede };
}

/**
 * One `self` batch, split (evo-c1): each fresh space routine runs in a turn of its own, a stale
 * one is stood down before any turn, and the unrelated rows keep their one shared pass.
 */
export async function runSelfRows(
  runner: DeliveryRoutine,
  get: (id: string) => Promise<StoredNotification | undefined>,
  rowIds: readonly string[],
  runSingle: (id: string, text: string) => Promise<unknown>,
  runMany: (ids: string[]) => Promise<unknown>,
): Promise<void> {
  const plain: string[] = [];
  for (const id of rowIds) {
    const row = await get(id);
    if (row === undefined) continue;
    const verdict = await runner.classify(row);
    if (verdict.kind === "stale") {
      await runner.supersede(id);
    } else if (verdict.kind === "fresh") {
      await runSingle(id, verdict.text);
    } else {
      plain.push(id);
    }
  }
  if (plain.length > 0) await runMany(plain);
}
