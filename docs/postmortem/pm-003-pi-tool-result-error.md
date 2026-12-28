# pm-003: the executor dropped isError and durationMs from tool results

Item: `d-pierr-1` (commit `2dc8d873`)

## Symptom

A task's recorded `tool_result` events had no failure flag and no duration. A tool call that failed was recorded the
same way as one that succeeded, so every reader of the task's events (the task round, the tool stream projection)
could not tell them apart.

## Root Cause

The pi wire handler in `apps/gateway/src/executor/pi-events.ts` mapped `tool_execution_end` to
`{ type: "tool_result", toolUseId, text }` and read only `result.content`. pi's record also carries `isError` and
`durationMs`; the boundary parser dropped both, and the `TaskEvent` type in `apps/gateway/src/executor/types.ts` had
no field for them, so nothing downstream could ask.

## Kernel Invariant

An executor's wire boundary keeps the execution outcome it is given: a `tool_result` event carries `isError` when the
wire gives a boolean and `durationMs` when it gives a finite non-negative number, and omits each field otherwise. An
unknown or malformed value becomes an absent field, never a throw and never a guessed value.

## Regression Test

- `apps/gateway/src/executor/pi-events.test.ts`: a `tool_execution_end` with `isError` and `durationMs` emits both,
  and malformed values are omitted.
- `apps/gateway/src/agent/task-round.test.ts`: a recorded tool result keeps the optional `isError` and `durationMs` in
  `ha_task_events`.
