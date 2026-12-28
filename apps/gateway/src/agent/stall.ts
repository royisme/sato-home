// s-stall-1: the stall watchdog of one executor session. A running task whose executor shows no
// event for the limit below is not stopped at once: the owner is asked whether to keep waiting
// (s-prog-2; the owner's rule: ask first, then stop). The clock runs only while the task runs (never
// while it waits on the user). One small module; the clock is injected, and the driver wires it into
// its 3 s poll tick (agent/run-task.ts).
//
// The watchdog owns no I/O: the driver reads the row (is the task parked on the owner?) and the
// executor's live record (which tool calls run), and asks, so a test scripts everything through the
// ordinary fixture.
//
// s-prog-1: a running tool call emits no task event, so the silence limit depends on what runs. A
// bash call with a `timeout` may stay quiet until the timeout plus a minute; a tool call without one
// for 45 minutes; with no tool call pending it is the model's turn, and 15 minutes is long. Output
// the tool prints is activity: the clock starts over.

import type { PendingToolFact } from "../executor/stall-probe";
import type { TaskLive } from "../executor/types";

/** How long a running task's executor may stay silent, with no tool call pending (the model's turn). */
export const STALL_MS = 15 * 60 * 1000;
/** The limit with a tool call pending that gave no timeout. */
export const TOOL_STALL_MS = 45 * 60 * 1000;
/** What a bash call's own timeout is given on top, so the tool's end comes first. */
export const TOOL_TIMEOUT_SLACK_MS = 60 * 1000;
/** What the watchdog's failed result says for a routine, which is never asked: it ends by policy. */
export const STALL_RESULT_TEXT = "the executor went silent and the routine ended by policy";

/** The silence a running task's executor may keep: the longest limit of the tool calls pending. */
export const stallLimitMs = (tools: TaskLive["tools"]): number =>
  tools.length === 0
    ? STALL_MS
    : Math.max(
        ...tools.map((tool) =>
          tool.timeoutS === undefined ? TOOL_STALL_MS : tool.timeoutS * 1000 + TOOL_TIMEOUT_SLACK_MS,
        ),
      );

/**
 * k-execstream-1: the pending-tool probe's open call as a running tool, for an executor that keeps no
 * live record (Claude Code, an ACP guest): the stop card then names the call that went quiet (K10).
 */
export const probedTools = (fact: PendingToolFact | undefined): TaskLive["tools"] =>
  fact === undefined ? [] : [{ id: fact.toolUseId, kind: fact.tool, startedAt: fact.startedAt }];

export type StallAction = { kind: "none" } | { kind: "ask"; silentMs: number };

export type StallWatchdog = {
  /** The executor showed progress — an event arrived — so the silent clock starts over. */
  progress(): void;
  /**
   * One look on the poll tick. The clock runs only while the row is `running`: time spent in
   * `waiting_user` (or parked anywhere else) does not count, so the clock starts over. Silent for
   * the limit: `ask` once, with how long it was silent, and the clock starts over, so a task kept
   * waiting is asked again only after another full limit. `live` is the executor's record
   * (s-prog-1): its tool calls set the limit, and a change in it (a call began or ended, a tool
   * printed something new) counts as progress.
   */
  check(running: boolean, live?: Pick<TaskLive, "tools" | "moves">): StallAction;
};

/** The watchdog's own small state: when progress was last seen. */
export const stallWatchdog = (now: () => number): StallWatchdog => {
  let lastProgress = now();
  let seenMoves = 0;
  const progress = () => {
    lastProgress = now();
  };
  return {
    progress,
    check: (running, live) => {
      if (live !== undefined && live.moves !== seenMoves) {
        seenMoves = live.moves;
        progress();
      }
      if (!running) {
        lastProgress = now();
        return { kind: "none" };
      }
      const silentMs = now() - lastProgress;
      if (silentMs < stallLimitMs(live?.tools ?? [])) return { kind: "none" };
      lastProgress = now();
      return { kind: "ask", silentMs };
    },
  };
};
