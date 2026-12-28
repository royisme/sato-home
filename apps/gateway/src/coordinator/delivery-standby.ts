// A conversation going to standby (k-present-1): rows whose wake was told in that conversation and
// that the owner did not hear are moved to the phone path (`no-answer.ts`), at the button, at idle
// and at a restart. Owns only that move and its journal rows; `delivery.ts` owns telling rows.
// Caller: `coordinator/delivery.ts`, which passes the database, the clock and its `take` so moved
// rows are reconsidered at once. A test drives it through the delivery seam.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { append, type Conv } from "./journal";
import { candidatesAfter, moveCandidates, newestStandbySeq } from "./no-answer";
import type { StandbyCause } from "./delivery";

export function createStandby(deps: {
  database: SqliteDatabase;
  now(): number;
  onStage(stage: string, fields?: Record<string, unknown>): void;
  /** Reconsider every pending row now (`delivery.ts` `take`). */
  take(): Promise<void>;
}) {
  async function standby(conv: Conv, cause: StandbyCause): Promise<void> {
    try {
      const moved = await deps.database.transaction(async (tx) => {
        const previous = await newestStandbySeq(tx, conv);
        const at = deps.now();
        await append(tx, { at, kind: "standby", conv, payload: { cause } });
        if (cause === "button") return 0;
        return await moveCandidates(tx, conv, await candidatesAfter(tx, conv, previous), cause, at);
      });
      if (moved > 0) await deps.take();
    } catch (error) {
      deps.onStage("standby_failed", {
        conv,
        cause,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function recheck(): Promise<void> {
    try {
      await deps.database.transaction(async (tx) => {
        for (const conv of ["device", "page"] as const) {
          const previous = await newestStandbySeq(tx, conv);
          await moveCandidates(tx, conv, await candidatesAfter(tx, conv, previous), "restart", deps.now());
        }
      });
    } catch (error) {
      deps.onStage("standby_failed", {
        cause: "restart",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { standby, recheck };
}
