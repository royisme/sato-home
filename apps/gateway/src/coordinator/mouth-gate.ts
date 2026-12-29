// The gate before the mouth's words (k-gate-1, section 2a "JEV decides whether the agent speaks"): the judge is asked
// while the mouth's request already runs, and nothing of the mouth counts before the answer: not a word, not its end or
// failure, not its mark. The gate holds one delta, so the mouth's turn waits there and the whole reply is never kept.
// It reads no words. A judge that hears the voice gives its tone to the mouth's request, so there the mouth starts after it.
//
// Caller: `intake.ts`, for the first attempt of a mouth turn; it writes the rows. A test passes a scripted judge and talk.

import type { Route } from "../controller/mouth-route";
import type { JudgeAsked, JudgeDecision } from "./intake-types";

export type MouthGate = {
  asked: JudgeAsked;
  /** Aborted by the owner's cut only; the gate stops the mouth through a signal of its own, so a stopped mouth is never read as a cut. */
  owner: AbortSignal;
  /** Starts the mouth's request; `onRoute` takes its marks. */
  talk(signal: AbortSignal, onRoute: (route: Route) => void): AsyncIterable<string>;
  /** The answer that lets the mouth speak, before its mark and its words. */
  onAnswer(answer: JudgeDecision): void;
  /** The mouth's mark, once it counts; never called for a silent answer, a cut during the wait or a judge that throws. */
  onRoute(route: Route): void;
  /** The words were not said to the agent: the stream ends with no word. */
  onSilent(): void;
};

/** The mouth's words, from the judge's answer on; none after a silent answer or the owner's cut during the wait. A judge that throws fails the stream. */
export async function* behindGate({ asked, owner, talk, onAnswer, onRoute, onSilent }: MouthGate): AsyncGenerator<string> {
  if (asked.hears) {
    const answer = await asked.decision;
    if (owner.aborted) return;
    if (answer.silent) return onSilent();
    onAnswer(answer);
    yield* talk(owner, onRoute);
    return;
  }
  const request = new AbortController();
  let open = false;
  let mark: Route | undefined;
  const mouth = talk(AbortSignal.any([owner, request.signal]), (route) => {
    if (open) onRoute(route);
    else mark = route;
  })[Symbol.asyncIterator]();
  const first = mouth.next();
  // A failure before the answer waits for it: it is read below, or dropped with the mouth that was stopped.
  first.catch(() => {});
  const stop = (): void => {
    request.abort();
    // Not awaited: the stopped request may still wind down, and nothing of it counts, a failure neither.
    mouth.return?.().catch(() => {});
  };
  let answer: JudgeDecision;
  try {
    answer = await asked.decision;
  } catch (error) {
    stop();
    throw error;
  }
  if (owner.aborted) return stop();
  if (answer.silent) {
    stop();
    return onSilent();
  }
  open = true;
  onAnswer(answer);
  if (mark !== undefined) onRoute(mark);
  try {
    for (let next = await first; next.done !== true; next = await mouth.next()) yield next.value;
  } finally {
    await mouth.return?.();
  }
}
