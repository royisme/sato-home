# pm-002: a page snapshot overwrote live lines, and an idle frame carried no reason

Item: `k-webuiledger-1` (commit `b92a03bd`)

## Symptom

The chat page reads a room in two ways at once: a `GET /api/conversations/lines` snapshot and the room's SSE stream.
Three races showed:

1. A snapshot asked before a line arrived live replaced the room's lines and dropped that live line.
2. A snapshot asked under an older entry of the room (the room was left and entered again while it was in flight)
   still wrote its lines.
3. The page's own send showed twice or flickered: once as the optimistic row and again when its `owner_said` line came
   back, because nothing tied the two together.

Separately, the stream's `idle` frame said only that a turn ended. A signal that ends no turn could not be told apart
from a completed, aborted or failed turn, so the page would run turn-end work on it.

## Root Cause

`apps/webui/src/chatStore.ts` applied a newest snapshot as `lines: page.lines`: the snapshot was treated as the
whole truth at the moment it was applied, not at the moment it was asked. No entry fence or live-write clock existed,
and the send carried no id the server stored. On the gateway side `apps/gateway/src/channels/page/conversations.ts`
emitted `idle` with at most `failed: true`.

## Kernel Invariant

- The server's `seq` is the one order of lines; the page dedupes by `seq`.
- A newest snapshot writes nothing when it was asked under an older room entry, and otherwise keeps every held line
  that came live after the read started (`decideSnapshotApplication` in `apps/webui/src/roomLedger.ts`).
- Only `chatStore.ts` and `roomLedger.ts` write a room's lines, and `chatStore.ts` writes them only through
  `mergeLines` and `decideSnapshotApplication`.
- A send carries a `clientMsgId` that the journal stores on its `owner_said` row and the lines read and stream return;
  the id never reaches the model's input.
- Every `idle` frame names its reason: `completed`, `aborted`, `failed` or `reset`; `reset` does no turn-end work.

## Regression Test

- `apps/webui/src/roomLedger.test.ts`: a snapshot from an older entry writes nothing, a snapshot asked before a live
  line keeps it, a send is claimed by its key from either path, and an `idle` with reason `reset` does no turn-end work.
- `apps/webui/src/fences.test.ts`: the source fence that no production file but the store and the ledger writes a
  room's lines, and that the store uses the ledger's helpers.
- `apps/gateway/src/channels/page/conversations-chat.test.ts`: a send's `clientMsgId` is kept on its line, returned
  by the lines read and the stream, bounded at the boundary, and never reaches the turn.
