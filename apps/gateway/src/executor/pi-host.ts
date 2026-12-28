// The host gate of the pi backend (s-host-1, docs/host-exec-design.md section 3a): a host_exec request
// from the sandboxed child is checked, parked for the owner, and run by the gateway only on an allow.
// The child never runs it. Each allow covers the one parked call it answers; nothing is remembered.
// Callers: executor/pi.ts.

import {
  checkHostCall, hostResultText, NOT_RUN_TEXT, quoteArgv, refusedText, runHostCommand, type HostCall,
} from "./host-exec";
import type { AnswerOutcome, StartTaskParams, TaskEvent, TaskHandle } from "./types";

type Approval = Extract<TaskEvent, { type: "approval_request" }>;

export function createHostGate(task: StartTaskParams, emit: (event: TaskEvent) => void) {
  /** The calls the owner has not answered yet, by request id. */
  const parked = new Map<string, HostCall>();
  /** The runs in flight; a stop aborts them, which kills their process groups. */
  const running = new Set<AbortController>();

  const verdict = (
    layer: "rule" | "owner",
    shown: { command: string; cwd: string },
    decision: "allow" | "ask" | "deny",
    reason: string,
  ) =>
    emit({
      type: "verdict", layer, class: "host_exec", tool: "host_exec",
      input: { command: shown.command, cwd: shown.cwd }, verdict: decision, reason,
    });

  return {
    /** A host_exec request: refused before any card, or parked and raised as an approval. */
    request(handle: TaskHandle, event: Approval) {
      const checked = checkHostCall(event.input, task);
      if ("refused" in checked) {
        // The audit row names what was asked, as far as the request was an argv at all.
        const { argv, cwd } = event.input as { argv?: unknown; cwd?: unknown };
        verdict(
          "rule",
          { command: Array.isArray(argv) ? quoteArgv(argv.map(String)) : "", cwd: typeof cwd === "string" ? cwd : "" },
          "deny",
          checked.refused,
        );
        handle.reply?.(event.requestId, refusedText(checked.refused));
        return;
      }
      parked.set(event.requestId, checked.call);
      verdict("rule", checked.call, "ask", "host_exec: runs outside the sandbox");
      // The input is the normalised call, so the digest covers exactly what will run.
      emit({ type: "approval_request", requestId: event.requestId, tool: "host_exec", input: checked.call });
    },

    /** The owner's answer (or an expiry or a routine's policy, which are denies); undefined when the id is not parked here. */
    answer(requestId: string, decision: "allow" | "deny", handle: TaskHandle): AnswerOutcome | undefined {
      const call = parked.get(requestId);
      if (call === undefined) return undefined;
      parked.delete(requestId);
      if (decision === "deny") {
        verdict("owner", call, "deny", "host_exec: not allowed (denied, expired or by policy)");
        handle.reply?.(requestId, NOT_RUN_TEXT);
        return { outcome: "denied" };
      }
      // The allow is on record before the run starts, so a crash mid-run still leaves it.
      verdict("owner", call, "allow", "host_exec: allowed once by the owner");
      const controller = new AbortController();
      running.add(controller);
      void runHostCommand(call, task, { signal: controller.signal }).then((run) => {
        running.delete(controller);
        handle.reply?.(requestId, hostResultText(call, run));
      });
      return { outcome: "allowed" };
    },

    /**
     * An interrupt, a cancel or a session swap: nothing parked stays answerable, so a late allow runs
     * nothing. Each parked dialog gets the not-run text, because pi's abort is not known to unblock an
     * open dialog; every running command is killed.
     */
    stop(handle: TaskHandle | undefined) {
      for (const requestId of parked.keys()) handle?.reply?.(requestId, NOT_RUN_TEXT);
      parked.clear();
      for (const controller of running) controller.abort();
    },
  };
}
