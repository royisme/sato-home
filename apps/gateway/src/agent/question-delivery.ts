// Delivery after a question claim (evo-0b). Questions supplies the live registry and notifier.
// Only a matching result in the task event transaction confirms delivery, including after a restart.
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { emitAttentionChanged } from "../channels/page/attention-events";
import { ASK_TOOL, askResult } from "../executor/pi-wire";
import type { TaskHandle } from "../executor/types";
import { createStageLog } from "../ops/log";
import type { Notifier } from "../reach/notify";
import { stillAsked } from "./cap-question";
import { resumeRecap, type RecapEvent } from "./resume-recap";
import { nextSeq, openToolCalls, questionOptions, TERMINAL_SQL } from "./task-model";

/** Task evidence when the executor never confirmed a committed answer. */
const UNCERTAIN = "ask_owner: delivery uncertain";
const stage = createStageLog("agent/question-delivery.ts");

type Delivery = {
  database: SqliteDatabase;
  handles?: Map<string, TaskHandle>;
  notifier?: Notifier;
  now(): number;
};

/** The notification can fail independently of the committed answer. Never retry a send blindly. */
export async function deliverAnswer(
  deps: Delivery, taskId: string, requestId: string, answer: string,
  /** The task's revision as the claim left it; a caller with none means the question's own, plus one. */
  claimRevision?: number,
): Promise<void> {
  try {
    await deps.notifier?.acknowledgeQuestion(requestId);
  } catch {
    stage("question_ack_failed", { task: taskId, requestId });
  }
  // A stop decided while the notification was in flight wins: nothing is sent, so no executor wakes (evo-p1-fix).
  const claimed = await deps.database.get<{ ask_delivery: string }>(
    `UPDATE ha_requests SET ask_delivery = CASE WHEN EXISTS (
         SELECT 1 FROM ha_tasks WHERE id = ha_requests.task AND state IN (${TERMINAL_SQL}, 'cancel_requested', 'needs_attention')
       ) OR EXISTS (
         SELECT 1 FROM ha_requests AS cap WHERE cap.task = ha_requests.task AND cap.kind = 'time_cap'
           AND cap.status IN ('denied', 'expired') AND cap.task_revision > ha_requests.task_revision
       ) THEN 'abandoned' ELSE 'sending' END
      WHERE id = ? AND task = ? AND kind = 'question' AND status = 'answered' AND ask_delivery = 'ready'
      RETURNING ask_delivery`,
    requestId, taskId,
  );
  if (claimed?.ask_delivery === "abandoned") emitAttentionChanged();
  if (claimed?.ask_delivery !== "sending") return;
  try {
    if (deps.handles?.get(taskId)?.choose?.(requestId, answer)) return;
  } catch {
    stage("question_send_failed", { task: taskId, requestId });
  }
  await deps.database.transaction(async (tx) => {
    const changed = await tx.runCounted(
      `UPDATE ha_requests SET ask_delivery = CASE WHEN EXISTS (
         SELECT 1 FROM ha_tasks WHERE id = ? AND state IN (${TERMINAL_SQL}, 'cancel_requested')
       ) THEN 'abandoned' ELSE 'uncertain' END WHERE id = ? AND ask_delivery = 'sending'`, taskId, requestId,
    );
    if (!changed) return;
    const parked = await tx.get<{ revision: number; hop: number }>(
      `UPDATE ha_tasks SET state = 'needs_attention', revision = revision + 1,
         last_evidence_text = ?, last_evidence_at = ?
       WHERE id = ? AND state IN ('running', 'waiting_user')
         AND revision = COALESCE(?, (SELECT task_revision + 1 FROM ha_requests WHERE id = ?))
       RETURNING revision, hop`, UNCERTAIN, deps.now(), taskId, claimRevision ?? null, requestId,
    );
    if (parked) await deps.notifier?.enqueue({
      id: `n-${crypto.randomUUID()}`, taskId, ...parked, kind: "failed", priority: 1, text: UNCERTAIN,
    }, tx);
  });
}

/** The event sequence disambiguates call IDs reused after an init. True when a delivery changed state. */
export async function recordAnswer(tx: SqliteExecutor, taskId: string, callId: string, seq: number): Promise<boolean> {
  return await tx.runCounted(
    `UPDATE ha_requests SET ask_delivery = 'recorded'
      WHERE task = ? AND kind = 'question' AND status = 'answered' AND ask_call_id = ? AND ask_use_seq = ?
        AND ask_delivery IN ('sending','uncertain')`, taskId, callId, seq,
  ) > 0;
}

export type HeldQuestion = { requestId: string; callId: string; question: string; options: string[] };
/** The hour's unanswered cap beside a question: the resumed driver polls it instead of asking again (evo-p1-fix). */
export type OpenCap = { requestId: string; expiresAt: number };

/** The same answer fact goes into the recap whether the owner answered before or after restart. */
export const answerNote = (question: string, result: string): string =>
  `Your ask_owner call got no result because the gateway restarted. Its question: ${JSON.stringify(question)}. Its result: ${result}`;

type Recovery =
  | { kind: "clear" }
  | { kind: "blocked"; evidence: string }
  | { kind: "hold"; question: HeldQuestion; cap?: OpenCap }
  | { kind: "resume"; recap: string; cap?: OpenCap };

/** A crash may predate the in-flight marker fix. Reconstruct the set even when the marker is null. */
export async function reconcileQuestion(
  tx: SqliteExecutor,
  row: { id: string; state: string; revision: number; session_id: string | null; objective: string; in_flight_tool_seq: number | null },
  at: number,
): Promise<Recovery> {
  const { open } = await openToolCalls(tx, row.id);
  const requests = await tx.all<{
    id: string; kind: string; status: string; task_revision: number; ask_call_id: string | null; ask_use_seq: number | null;
    spoken_prompt: string; input_redacted: string | null; ask_delivery: string | null; heard_text: string | null; created_at: number;
    expires_at: number;
  }>(`SELECT * FROM ha_requests WHERE task = ? AND (status = 'pending' OR
        (kind = 'question' AND status = 'answered' AND ask_delivery IN ('ready','sending','uncertain')))`, row.id);
  if (requests.some((request) => request.ask_delivery === "sending")) {
    await tx.run(`UPDATE ha_requests SET ask_delivery = 'uncertain'
      WHERE task = ? AND kind = 'question' AND ask_delivery = 'sending'`, row.id);
  }
  // An orphan marker has no event to pair, so there is no evidence that rerunning is safe.
  if (row.in_flight_tool_seq !== null && !await tx.get(
    "SELECT 1 FROM ha_task_events WHERE task = ? AND seq = ? AND kind = 'tool_use'", row.id, row.in_flight_tool_seq,
  )) return { kind: "blocked", evidence: `tool call ${row.in_flight_tool_seq} has no recorded event` };
  const call = open[0];
  if (!call && !requests.some((request) => request.ask_delivery)) return { kind: "clear" };
  const blocked = {
    kind: "blocked" as const,
    evidence: call ? `tool call ${call.seq} (${call.tool}) has no result: the restart may have interrupted it`
      : UNCERTAIN,
  };
  // A pending time cap lives beside the question (evo-p1-fix): it is reconciled apart and stays open.
  const capped = requests.find((request) => request.kind === "time_cap");
  const cap = capped === undefined ? {} : { cap: { requestId: capped.id, expiresAt: capped.expires_at } };
  const others = requests.filter((request) => request.kind !== "time_cap");
  const request = others[0];
  if (!call || open.length !== 1 || call.tool !== ASK_TOOL || typeof call.id !== "string" || !call.id ||
    !row.session_id || others.length !== 1 || request?.kind !== "question") return blocked;
  if ((request.ask_call_id !== null && request.ask_call_id !== call.id) ||
    (request.ask_use_seq !== null && request.ask_use_seq !== call.seq)) return blocked;
  // v35 had no call binding. Backfill only an unambiguous match, so a held result can close it too.
  if (request.ask_call_id === null || request.ask_use_seq === null) {
    if (call.question !== request.spoken_prompt || call.options !== request.input_redacted) return blocked;
    const bound = await tx.runCounted(`UPDATE OR IGNORE ha_requests SET ask_call_id = ?, ask_use_seq = ? WHERE id = ?`,
      call.id, call.seq, request.id);
    if (bound !== 1) return blocked;
  }
  const options = questionOptions(request.input_redacted);
  if (request.status === "pending" && row.state === "waiting_user" &&
    await stillAsked(tx, { ...request, task: row.id }, row.revision)) {
    return { kind: "hold", question: { requestId: request.id, callId: call.id, question: request.spoken_prompt, options }, ...cap };
  }
  // The claim added one revision; before it only caps may have moved the task (evo-p1-fix).
  const waits = capped === undefined ? "running" : "waiting_user";
  if (request.ask_delivery !== "ready" || request.heard_text === null || row.state !== waits ||
    !await stillAsked(tx, { ...request, task: row.id }, row.revision - 1)) return blocked;

  // Only ready proves the old process never sent the answer. Consume it and close the call atomically.
  const text = askResult(options, request.heard_text);
  const history = await tx.all<RecapEvent>(
    "SELECT kind, payload, created_at FROM ha_task_events WHERE task = ? ORDER BY seq", row.id,
  );
  const recap = resumeRecap({ objective: row.objective, note: answerNote(request.spoken_prompt, text) }, history);
  const claimed = await tx.runCounted(
    "UPDATE ha_requests SET ask_delivery = 'recorded' WHERE id = ? AND status = 'answered' AND ask_delivery = 'ready'", request.id,
  );
  // A task with its cap still open keeps waiting, so the owner can still answer the cap.
  const moved = await tx.runCounted(`UPDATE ha_tasks SET state = ?, revision = revision + 1,
    in_flight_tool_seq = NULL, last_evidence_text = ?, last_evidence_at = ? WHERE id = ? AND state = ? AND revision = ?`,
    capped === undefined ? "recovering" : waits, text, at, row.id, waits, row.revision);
  if (claimed !== 1 || moved !== 1) throw new Error("Question recovery lost its task or request");
  await tx.run("INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, 'tool_result', ?, ?)",
    row.id, await nextSeq(tx, row.id), JSON.stringify({ type: "tool_result", toolUseId: call.id, text }), at);
  return { kind: "resume", recap, ...cap };
}
