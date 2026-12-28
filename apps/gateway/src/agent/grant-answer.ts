// The grant half of the controller's answer (s-sbx-2): what the request row says afterwards, what
// the task's state is, and what the audit line says. Kept apart from tasks.ts, which owns the
// whole answer, so both stay readable.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { emitAttentionChanged } from "../channels/page/attention-events";
import type { AnswerOutcome } from "../executor/types";
import { grantAuditFields, grantDecision } from "./grant-audit";

/** The request a grant answer closes. */
export type GrantRequest = { id: string; task: string; path: string };

/**
 * Record what the owner's answer did to a write grant (s-sbx-2).
 *
 * A denial ends in `needs_attention`, like an expiry and a night without an answer: the task asked
 * for a path it did not get, and nothing else will ask again. A grant the host refuses at the
 * owner boundary (the path changed while the owner was reading) is `refused` in the row, never
 * `approved`: the answer changed nothing.
 */
export const applyGrantAnswer = async (
  database: SqliteDatabase,
  request: GrantRequest,
  decision: "allow" | "deny",
  outcome: AnswerOutcome | undefined,
  via: string,
  onStage?: (stage: string, fields?: Record<string, unknown>) => void,
): Promise<"approved" | "denied" | "refused"> => {
  const grant = grantDecision(decision, outcome);
  if (decision === "allow" && grant.status === "refused") {
    await database.transaction(async (transaction) => {
      await transaction.run("UPDATE ha_requests SET status = ? WHERE id = ?", grant.status, request.id);
      await transaction.run(
        "UPDATE ha_tasks SET state = ?, revision = revision + 1 WHERE id = ?",
        grant.state,
        request.task,
      );
    });
    // tasks.ts announced the answer before this write; the page re-reads the request as refused (evo-review-fixes).
    emitAttentionChanged();
  }
  onStage?.(
    "write_grant",
    grantAuditFields({ task: request.task, path: request.path, outcome: grant.outcome, via }),
  );
  return grant.status;
};
