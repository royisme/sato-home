// The host-built question ask (s-ask-3): a question row is spoken by the host's own fixed line —
// the task asks, and the answer is on the phone — instead of `conversation.announce`, so the
// options are never read out as a menu the voice could answer (the voice cannot answer a question
// yet, s-ask-2). The line is the owner's language at the moment it is said (i79).
// Caller: voice-loop.ts, which hands this to the SpeechScheduler next to `conversation.announce`.

import type { Notification } from "../types";
import { FIXED_LINES } from "./fixed-lines";
import type { Lang } from "./host-lines";

/** The batch is nothing but questions: every item is one. */
const isQuestionBatch = (batch: Notification[]) =>
  batch.length > 0 && batch.every((item) => item.kind === "question");

/**
 * The spoken line of a batch of question notifications, or undefined when the batch is anything
 * else (the announcement falls back to `conversation.announce`). One line per question, and the
 * question's own words only — its options never reach the voice.
 */
export function questionAskSource(
  batch: Notification[],
  deps: { language(): Lang },
): AsyncIterable<string> | undefined {
  if (!isQuestionBatch(batch)) return undefined;
  return (async function* () {
    const lines = FIXED_LINES[deps.language()];
    for (const item of batch) {
      yield lines.questionAsk(item.text);
    }
  })();
}
