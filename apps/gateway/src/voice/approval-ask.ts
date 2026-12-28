// The host-built approval ask (i79): when a whole announcement batch is approval asks, the
// scheduler's `announce` source becomes these fixed lines — one per still-pending request, in the
// owner's language — instead of `conversation.announce`, so the ask itself costs no model call.
// Caller: voice-loop.ts, which hands this to the SpeechScheduler next to `conversation.announce`.

import type { PendingRequest } from "../agent/tools";
import type { Notification } from "../types";
import { HOST_LINES, type Lang } from "./host-lines";

/** One language's ask lines, the type of `HOST_LINES[lang]`. */
type HostAskLines = (typeof HOST_LINES)[Lang];

/**
 * The spoken ask of one request, fixed by code: a command outside the sandbox has its own host line
 * (s-host-2, docs/host-exec-design.md section 5); every other request takes the approval line its
 * risk picks. Both callers — the announcement batch and the oral window's `askNext` — speak the
 * same line for the same request, so the owner hears one ask.
 */
export function askLine(
  lines: HostAskLines,
  request: { kind?: string; summary: string; risk?: "normal" | "high" },
): string {
  return request.kind === "host_exec"
    ? lines.hostExecAsk(request.summary)
    : lines.approvalAsk(request.summary, request.risk ?? "normal");
}

/** The batch is nothing but approval asks: every item is one, with the request it asks about. */
const isApprovalBatch = (batch: Notification[]) =>
  batch.length > 0 && batch.every((item) => item.kind === "approval_needed" && item.requestId !== undefined);

/**
 * The spoken ask for a batch of `approval_needed` notifications, or undefined when the batch is
 * anything else (the announcement falls back to `conversation.announce`). A request that is no
 * longer pending yields nothing: the owner cannot answer what is already gone.
 */
export function approvalAskSource(
  batch: Notification[],
  deps: { requests(): PendingRequest[] | Promise<PendingRequest[]>; language(): Lang },
): AsyncIterable<string> | undefined {
  if (!isApprovalBatch(batch)) return undefined;
  return (async function* () {
    const lines = HOST_LINES[deps.language()];
    const pending = await deps.requests();
    for (const item of batch) {
      const request = pending.find((candidate) => candidate.requestId === item.requestId);
      if (request === undefined) continue;
      yield askLine(lines, request);
    }
  })();
}
