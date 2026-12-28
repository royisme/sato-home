// The agent's own wait line ahead of a reply's deltas (k-filler-1). Moved out of `voice/turn.ts`
// (d-noise-1), whose `speakReply` is the one caller; the lines themselves are the agent's own, picked
// by `agent/wait-lines.ts`. A test replaces the clock and the picker through the Turn's options.

import type { Clock } from "./clock";

/**
 * The reply's deltas with the agent's own wait line ahead of them (k-filler-1): when no reply
 * text has arrived within the configured wait of the submit — the model is still thinking —
 * one random line of the agent's own is yielded first, as a finished sentence, so the sentence
 * chain speaks it before the reply's first sentence and never over it. At most one per turn;
 * after an abort nothing is yielded or logged; the line is not part of the conversation.
 * `RESPONSE_STARTED` and `firstToken` stay on the model's first delta: the Turn's `tapReply` sits
 * inside this wrapper.
 */
export async function* withWaitLine(
  tapped: AsyncGenerator<string>,
  options: {
    wait?: { ms: number; pick(): string | undefined };
    signal: AbortSignal;
    clock: Clock;
    onStage?: (stage: string, fields?: Record<string, unknown>) => void;
  },
): AsyncGenerator<string> {
  const { wait, signal, clock } = options;
  if (wait === undefined || wait.ms <= 0) {
    yield* tapped;
    return;
  }
  const { ms, pick } = wait;
  let fire!: () => void;
  const fired = new Promise<void>((resolve) => (fire = resolve));
  const timer = clock.setTimer(fire, ms);
  // The model's first delta races the timer: a reply that started needs no line, and one that
  // settles together with the fire wins.
  const first = tapped.next();
  const started = await Promise.race([first.then((result) => ({ result })), fired.then(() => undefined)]);
  clock.clearTimer(timer);
  if (started !== undefined) {
    if (started.result.done) return;
    yield started.result.value;
    yield* tapped;
    return;
  }
  // The wait passed with no reply text: the line is the agent's own words, spoken only while the
  // turn lives and only when the agent wrote one. The stage line carries the wait, never the text.
  // The first delta may still fail while the line is being spoken: it is awaited below, and this
  // keeps the pending rejection from firing unhandled until then.
  first.catch(() => {});
  const line = signal.aborted ? undefined : pick();
  if (line !== undefined) {
    options.onStage?.("wait_line", { ms });
    yield line;
  }
  const result = await first;
  if (result.done) return;
  yield result.value;
  yield* tapped;
}
