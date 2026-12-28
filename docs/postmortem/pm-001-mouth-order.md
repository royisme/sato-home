# pm-001: a later reply to later words entered a turn's history before its trigger

Item: `d-mouthorder-1` (commit `a84fbfc1`)

## Symptom

Two minds write into one conversation journal: the mouth answers each owner row at once, and the brain answers a
trigger row later. When the brain's turn on trigger row N built its context after the mouth had already answered a
newer owner row N+1, the history the brain read held the reply to N+1 before row N. The next turn then read the
conversation in a different order than the journal's `seq` order, so the order of lines flipped between turns.

## Root Cause

`buildContext` in `apps/gateway/src/controller/context.ts` kept every `agent_said` row regardless of its `seq`:
the history filter was `kind === "agent_said" || kind === "summary" || seq < trigger.seq`. The assumption was that
any agent row at or after the trigger is the reply to the trigger. With two minds writing concurrently that is false:
an `agent_said` row after the trigger can carry `reply_to` of a later owner row.

## Kernel Invariant

A turn's history holds every row before its trigger, every `summary` row whatever its `seq`, and, from the trigger on,
only `agent_said` rows whose `reply_to` equals the trigger's `seq`. A row that answers other words, and those words
themselves, are not history yet; they enter in `seq` order on the turn that reaches them. The journal's `seq` stays
the one order of a conversation.

## Regression Test

- `apps/gateway/src/controller/context.test.ts`: a brain turn on a wake at seq 3 with a later owner row (seq 4) and
  the mouth's reply to it (seq 5, `reply_to: 4`) builds a history of the summary, row 1 and row 2 only; rows 4 and 5
  are absent.
