# Kernel postmortems

A postmortem here records one defect of the kernel (coordinator, controller turn, executors, channels, guards) or of
the page's protocol layer: what broke, why, which invariant now holds, and which test keeps it. It exists so the next
change to the same seam can find the rule and the test that guards it before it touches the code.

## The K6 rule: kernel only

A record names protocols, concurrency state machines, auth and security boundaries, and recovery. It never names an
owner's business scenario, the owner's words, a product feature the agent grew, or anything the owner asked for in a
conversation. Write the defect as a contract between parts (a row, an event, a frame, a version, an order), with
synthetic values if an example is needed. A record that needs a scenario to make sense is not a kernel postmortem.

No record holds a local home path, an email address, a key or a token.

## Template

File name: `pm-<three digits>-<slug>.md`. `bun scripts/check-postmortem-hints.ts` checks every `pm-*.md` file: the four
sections below exist, at least one test file path is cited in backticks, every cited test path exists in the
repository, and the text holds no local path or secret.

```markdown
# pm-NNN: <one line>

Item: `<item id>` (commit `<short sha>`)

## Symptom

What a part observed: the wrong row, event, frame, order or status, in protocol terms.

## Root Cause

The code path and the assumption that was false, with `path` references.

## Kernel Invariant

The rule that now holds, stated so a reviewer can check a later change against it.

## Regression Test

- `path/to/file.test.ts`: what it proves.
```

## Records

- [pm-001](pm-001-mouth-order.md): a later reply to later words entered a turn's history before its trigger (`d-mouthorder-1`).
- [pm-002](pm-002-webui-room-ledger.md): a page snapshot overwrote live lines, and an idle frame carried no reason (`k-webuiledger-1`).
- [pm-003](pm-003-pi-tool-result-error.md): the executor dropped `isError` and `durationMs` from tool results (`d-pierr-1`).
