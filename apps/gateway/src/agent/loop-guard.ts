// s-guard-1: the repeat counter of one executor session — the first layer of cindy's loop guard
// only (ops/cindy packages/maker-core/src/agents/shared/loop-guard.ts): no model review, no
// sliding window, just "the same tool_use, verbatim, this many times in a row". Four identical
// consecutive `tool_use` events cause one interrupt; if four more of the same call follow it, the
// session is cancelled and the task ends failed with one notification. A different call breaks the
// streak and re-arms the interrupt, so a varied sequence never trips the guard.
//
// The guard owns no I/O; the driver (agent/run-task.ts) records the event first, then acts on the
// verdict, the same way it serves the stall watchdog (agent/stall.ts).

import { isDeepStrictEqual } from "node:util";
import type { TaskEvent } from "../executor/types";

/** How many identical consecutive `tool_use` events trip one interrupt (cindy's layer 1). */
export const LOOP_REPEATS = 4;
/** What the guard's cancel says: the sentence the owner's one notification reads. */
export const LOOP_RESULT_TEXT =
  "the executor repeated the same tool call without change and did not answer the interrupt";

export type LoopAction = { kind: "none" } | { kind: "interrupt" } | { kind: "cancel" };

export type LoopGuard = {
  /**
   * One executor event. Only `tool_use` counts: the call's identity is the tool and its input
   * (the id differs per call); any other event leaves the streak alone, so a tool's own results
   * never reset it.
   */
  observe(event: TaskEvent): LoopAction;
};

/** The guard's own small state: the last call, and how many times it has come in a row. */
export const loopGuard = (): LoopGuard => {
  let last: { tool: string; input: unknown } | undefined;
  let streak = 0;
  return {
    observe: (event) => {
      if (event.type !== "tool_use") return { kind: "none" };
      const identical =
        last !== undefined && last.tool === event.tool && isDeepStrictEqual(last.input, event.input);
      last = { tool: event.tool, input: event.input };
      streak = identical ? streak + 1 : 1;
      // One interrupt per four; the second four of the same call cancel. A broken streak
      // restarts at one, so the next loop earns its own interrupt first.
      if (!identical || streak % LOOP_REPEATS !== 0) return { kind: "none" };
      return streak === LOOP_REPEATS * 2 ? { kind: "cancel" } : { kind: "interrupt" };
    },
  };
};
