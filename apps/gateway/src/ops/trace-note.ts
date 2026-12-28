// The trace note (k-turntrace-1, P-S5): when a brain turn outside `self` made many tool calls, or a tool failed and
// then succeeded in it, one `self_input` row for `self` states those facts and names the scrubbed trace file
// (agent/turn-trace.ts). Same shape as ops/idle-note.ts and ops/friction-note.ts: facts only, no step (K1, K3).
// `traceArchiveOf` is the controller turn's archive: it writes the trace, reindexes it for memory_search and
// sends the note. None of it ever fails the turn (E3): an error is one stage line.
//
// Caller: wiring/controller.ts. A test passes a temp persona directory, a recording notifier and announce hook.

import type { Stage } from "../agent/memory";
import { writeTurnTrace, type TraceArchive, type TraceTurn, type TurnTraceSummary } from "../agent/turn-trace";
import type { Label } from "../coordinator/threads";
import type { Notifier } from "../reach/notify";
import type { Notification } from "../types";
import { selfInputRow } from "./wake";

/** A turn with at least this many tool calls is noted. */
export const TRACE_NOTE_MIN_CALLS = 6;

/** Whether a written trace is noted: many calls, or a tool that failed and then succeeded. */
export const shouldNotifyTrace = (summary: Pick<TurnTraceSummary, "calls" | "recoveredTools">): boolean =>
  summary.calls >= TRACE_NOTE_MIN_CALLS || summary.recoveredTools.length > 0;

/** The note's text: facts only. */
export function traceNoteInput(options: { conv: string; seq: number; label: Label; summary: TurnTraceSummary }): string {
  const { summary } = options;
  const recovered = summary.recoveredTools.length > 0 ? `; recovered: ${summary.recoveredTools.join(", ")}` : "";
  return `[trace] Your brain turn in ${options.label(options.conv)} (reply to #${options.seq}) made ${summary.calls} tool calls (${summary.errors} failed${recovered}). Scrubbed trace: ${summary.relPath}. The owner did not ask for anything.`;
}

export type TraceNoteDeps = {
  label: Label;
  notifier: Pick<Notifier, "enqueue">;
  /** The announce hook (`controller.announce`): delivery takes the new row. */
  announce(notification: Notification): void | Promise<unknown>;
  onStage: Stage;
};

/** Enqueue and announce the note when it applies; never for `self`. Never throws (E3). */
export async function enqueueTraceNote(options: TraceNoteDeps & { conv: string; seq: number; summary: TurnTraceSummary }): Promise<boolean> {
  const { conv, seq, summary } = options;
  if (conv === "self" || !shouldNotifyTrace(summary)) return false;
  try {
    const row = await options.notifier.enqueue(selfInputRow(`self:trace:${conv}:${seq}`, "wake", traceNoteInput({ conv, seq, label: options.label, summary })));
    await options.announce(row);
    options.onStage("trace_note", { conv, seq, calls: summary.calls, errors: summary.errors });
    return true;
  } catch (error) {
    options.onStage("trace_note_failed", { conv, seq, message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** The controller turn's trace archive: write the scrubbed file, then reindex it and send the note. */
export function traceArchiveOf(deps: TraceNoteDeps & {
  personaDir: string;
  envValues(): readonly string[];
  /** Index one written file (agent/search-index.ts `reindexFile`, which never throws). */
  reindex(path: string): Promise<void>;
}): TraceArchive {
  return {
    save: async (turn: TraceTurn) => writeTurnTrace({ personaDir: deps.personaDir, conv: turn.conv, seq: turn.seq, records: turn.records, envValues: deps.envValues(), onStage: deps.onStage }),
    saved: async (turn: TraceTurn, summary: TurnTraceSummary) => {
      try {
        await deps.reindex(summary.absPath);
      } catch (error) {
        deps.onStage("turn_trace_failed", { conv: turn.conv, seq: turn.seq, step: "reindex", message: error instanceof Error ? error.message : String(error) });
      }
      await enqueueTraceNote({ ...deps, conv: turn.conv, seq: turn.seq, summary });
    },
  };
}
